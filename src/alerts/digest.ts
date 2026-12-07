// Daily digest: once a day, at each chat's chosen UTC hour, one summary of
// every real (non-demo) wallet the chat watches.
import type { DigestSink, RiskService, SettingsStore, WatchStore } from "../core/ports.js";
import type { Digest } from "../core/types.js";

export interface DigestOptions {
  watches: WatchStore;
  risk: RiskService;
  settings: SettingsStore;
  sink: DigestSink;
  clock?: () => number;
  /** How often to check whether a digest is due. */
  checkEveryMs?: number;
  log?: (msg: string, err?: unknown) => void;
}

export interface DigestScheduler {
  /** Builds a chat's digest now, without sending it or marking it sent. */
  preview(chatId: number): Promise<Digest>;
  /** Sends every digest due at the current time (used by the timer and tests). */
  tick(): Promise<void>;
  stop(): void;
}

const utcDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function startDigest(opts: DigestOptions, autostart = true): DigestScheduler {
  const clock = opts.clock ?? Date.now;
  const log = opts.log ?? ((msg, err) => console.error(msg, err ?? ""));
  let running = false;

  async function build(chatId: number): Promise<Digest> {
    const watches = (await opts.watches.listByChat(chatId)).filter((w) => !w.demo);
    const digest: Digest = { chatId, at: clock(), wallets: [], failed: [] };
    for (const w of watches) {
      try {
        digest.wallets.push({ authority: w.authority, label: w.label, risk: await opts.risk.getRisk(w.authority) });
      } catch (err) {
        log(`digest: risk failed for ${w.authority}`, err);
        digest.failed.push({ authority: w.authority, label: w.label });
      }
    }
    return digest;
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      const now = clock();
      const hour = new Date(now).getUTCHours();
      const today = utcDate(now);
      const chats = [...new Set((await opts.watches.list()).filter((w) => !w.demo).map((w) => w.chatId))];
      for (const chatId of chats) {
        try {
          const s = await opts.settings.get(chatId);
          if (s.digestHourUtc !== hour || s.lastDigestDate === today) continue;
          // Mark first: a crash mid-send must not turn into a digest every minute.
          await opts.settings.update(chatId, { lastDigestDate: today });
          const digest = await build(chatId);
          if (digest.wallets.length || digest.failed.length) await opts.sink.sendDigest(digest);
        } catch (err) {
          log(`digest: failed for chat ${chatId}`, err);
        }
      }
    } finally {
      running = false;
    }
  }

  const timer = autostart ? setInterval(() => void tick(), opts.checkEveryMs ?? 60_000) : undefined;
  timer?.unref();
  return { preview: build, tick, stop: () => timer && clearInterval(timer) };
}
