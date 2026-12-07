import type { AlertSink, RiskService, Watch, WatchStore } from "../core/ports.js";
import type { AccountRisk, LiquidationEvent } from "../core/types.js";
import { stepAlert, type AlertState, type StepOutput } from "./machine.js";

export interface AlertLoopOptions {
  watches: WatchStore;
  risk: RiskService;
  sink: AlertSink;
  isDemo: (authority: string) => boolean;
  /** Poll interval for real wallets. */
  intervalMs: number;
  /** Tick interval; also the poll interval for demo wallets. */
  demoIntervalMs: number;
  /** Maximum concurrent wallet fetches. */
  concurrency?: number;
  /** Unix ms cutoff for liquidation history, defaulting to process start. */
  processStartedAt?: number;
  /** Muted chats still advance alert state, but nothing is sent (no backlog on unmute). */
  isMuted?: (chatId: number) => Promise<boolean>;
  log?: (msg: string, err?: unknown) => void;
}

export interface AlertLoop {
  /** Runs one tick now (used by tests and on startup). */
  tick(): Promise<void>;
  stop(): void;
}

interface Reading {
  risk: AccountRisk;
  liquidations?: LiquidationEvent[];
}

interface WatchProgress {
  createdAt: number;
  state?: AlertState;
  pending?: StepOutput & { delivered: number };
}

const watchKey = (w: Watch) => `${w.chatId}:${w.authority}`;

export function startAlertLoop(opts: AlertLoopOptions, autostart = true): AlertLoop {
  const log = opts.log ?? ((msg, err) => console.error(msg, err ?? ""));
  const processStartedAt = opts.processStartedAt ?? performance.timeOrigin;
  const concurrency = Math.max(1, Math.floor(opts.concurrency ?? 4));
  const progress = new Map<string, WatchProgress>();
  const lastPoll = new Map<string, number>();
  const inFlight = new Set<string>();
  const waiting: (() => void)[] = [];
  let activeFetches = 0;
  let listing = false;
  let stopped = false;

  async function fetchReading(authority: string): Promise<Reading | undefined> {
    if (activeFetches < concurrency) activeFetches++;
    else await new Promise<void>((resume) => waiting.push(resume));

    try {
      if (stopped) return;
      lastPoll.set(authority, Date.now());
      const [risk, liquidations] = await Promise.allSettled([
        opts.risk.getRisk(authority),
        opts.isDemo(authority) ? undefined : opts.risk.getLiquidations(authority),
      ]);
      if (risk.status === "rejected") {
        log(`alert loop: risk fetch failed for ${authority}`, risk.reason);
        return;
      }
      return { risk: risk.value, liquidations: liquidations.status === "fulfilled" ? liquidations.value : undefined };
    } finally {
      const resume = waiting.shift();
      if (resume) resume();
      else activeFetches--;
    }
  }

  async function deliver(watch: Watch, entry: WatchProgress): Promise<boolean> {
    const pending = entry.pending;
    if (!pending) return true;

    for (let i = pending.delivered; i < pending.events.length; i++) {
      const current = await opts.watches.listByChat(watch.chatId);
      if (stopped || !current.some((w) => w.authority === watch.authority && w.createdAt === watch.createdAt)) {
        if (progress.get(watchKey(watch)) === entry) progress.delete(watchKey(watch));
        return false;
      }
      const muted = await opts.isMuted?.(watch.chatId).catch(() => false);
      if (!muted) await opts.sink.send(watch.chatId, pending.events[i]!);
      pending.delivered++;
    }
    entry.state = pending.state;
    entry.pending = undefined;
    return true;
  }

  async function updateWatch(watch: Watch, reading: Promise<Reading | undefined> | undefined) {
    const key = watchKey(watch);
    const saved = progress.get(key);
    const entry = saved?.createdAt === watch.createdAt ? saved : { createdAt: watch.createdAt };
    progress.set(key, entry);

    try {
      if (!(await deliver(watch, entry))) return;
      const sample = await reading;
      if (!sample || stopped) return;
      entry.pending = {
        ...stepAlert({ ...sample, prev: entry.state, watchCreatedAt: watch.createdAt, processStartedAt }),
        delivered: 0,
      };
      await deliver(watch, entry);
    } catch (err) {
      log(`alert loop: watch update failed for ${watch.chatId} (${watch.authority})`, err);
    }
  }

  async function updateWallet(authority: string, watches: Watch[], due: boolean) {
    inFlight.add(authority);
    try {
      // Share one reading across chats and free the fetch slot before sending alerts.
      const reading = due ? fetchReading(authority) : undefined;
      await Promise.all([reading, ...watches.map((watch) => updateWatch(watch, reading))]);
    } catch (err) {
      log(`alert loop: wallet update failed for ${authority}`, err);
    } finally {
      inFlight.delete(authority);
    }
  }

  async function tick() {
    if (stopped || listing) return;
    listing = true;
    const jobs: Promise<void>[] = [];
    try {
      const watches = await opts.watches.list();
      if (stopped) return;
      const live = new Set(watches.map(watchKey));
      const byAuthority = new Map<string, Watch[]>();
      for (const watch of watches) {
        const group = byAuthority.get(watch.authority);
        if (group) group.push(watch);
        else byAuthority.set(watch.authority, [watch]);
      }
      for (const key of progress.keys()) if (!live.has(key)) progress.delete(key);
      for (const authority of lastPoll.keys()) if (!byAuthority.has(authority)) lastPoll.delete(authority);

      const now = Date.now();
      for (const [authority, group] of byAuthority) {
        if (inFlight.has(authority)) continue;
        const interval = opts.isDemo(authority) ? opts.demoIntervalMs : opts.intervalMs;
        const due = now - (lastPoll.get(authority) ?? -Infinity) >= interval - 50;
        if (due || group.some((watch) => progress.get(watchKey(watch))?.pending)) {
          jobs.push(updateWallet(authority, group, due));
        }
      }
    } catch (err) {
      log("alert loop: tick failed", err);
    } finally {
      listing = false;
    }
    await Promise.all(jobs);
  }

  const timer = autostart ? setInterval(() => void tick(), opts.demoIntervalMs) : undefined;
  return {
    tick,
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
    },
  };
}
