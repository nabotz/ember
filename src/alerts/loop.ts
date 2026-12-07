// Polls every watched wallet and pushes alert events to the sink. Demo
// wallets are polled on a short interval so the replay feels live; real
// wallets on a longer one to stay polite to the Phoenix API.
import type { AlertSink, RiskService, WatchStore } from "../core/ports.js";
import type { AccountRisk, LiquidationEvent } from "../core/types.js";
import { stepAlert, type AlertState } from "./machine.js";

export interface AlertLoopOptions {
  watches: WatchStore;
  risk: RiskService;
  sink: AlertSink;
  isDemo: (authority: string) => boolean;
  /** Poll interval for real wallets. */
  intervalMs: number;
  /** Tick interval; also the poll interval for demo wallets. */
  demoIntervalMs: number;
  log?: (msg: string, err?: unknown) => void;
}

export interface AlertLoop {
  /** Runs one tick now (used by tests and on startup). */
  tick(): Promise<void>;
  stop(): void;
}

export function startAlertLoop(opts: AlertLoopOptions, autostart = true): AlertLoop {
  const log = opts.log ?? ((msg, err) => console.error(msg, err ?? ""));
  const states = new Map<string, AlertState>();
  const lastPoll = new Map<string, number>();
  let running = false;

  async function tick() {
    if (running) return;
    running = true;
    try {
      const now = Date.now();
      const watches = await opts.watches.list();
      const due = new Set(
        watches
          .map((w) => w.authority)
          .filter((a) => now - (lastPoll.get(a) ?? 0) >= (opts.isDemo(a) ? opts.demoIntervalMs : opts.intervalMs) - 50),
      );

      // One fetch per wallet, however many chats watch it.
      const results = new Map<string, { risk: AccountRisk; liquidations?: LiquidationEvent[] }>();
      await Promise.all(
        [...due].map(async (authority) => {
          lastPoll.set(authority, now);
          try {
            const [risk, liquidations] = await Promise.all([
              opts.risk.getRisk(authority),
              opts.isDemo(authority) ? undefined : opts.risk.getLiquidations(authority).catch(() => undefined),
            ]);
            results.set(authority, { risk, liquidations });
          } catch (err) {
            log(`alert loop: risk fetch failed for ${authority}`, err);
          }
        }),
      );

      const live = new Set<string>();
      for (const w of watches) {
        const key = `${w.chatId}:${w.authority}`;
        live.add(key);
        const r = results.get(w.authority);
        if (!r) continue;
        const { state, events } = stepAlert({
          prev: states.get(key),
          watchCreatedAt: w.createdAt,
          risk: r.risk,
          liquidations: r.liquidations,
        });
        states.set(key, state);
        for (const e of events) {
          await opts.sink.send(w.chatId, e).catch((err) => log(`alert loop: send failed to ${w.chatId}`, err));
        }
      }
      for (const key of states.keys()) if (!live.has(key)) states.delete(key);
    } catch (err) {
      log("alert loop: tick failed", err);
    } finally {
      running = false;
    }
  }

  const timer = autostart ? setInterval(() => void tick(), opts.demoIntervalMs) : undefined;
  return {
    tick,
    stop: () => timer && clearInterval(timer),
  };
}
