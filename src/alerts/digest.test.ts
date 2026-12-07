import { describe, expect, it } from "vitest";
import type { DigestSink, RiskService, SettingsStore, Watch, WatchStore } from "../core/ports.js";
import { DEFAULT_CHAT_SETTINGS } from "../core/ports.js";
import type { AccountRisk, ChatSettings, Digest } from "../core/types.js";
import { startDigest } from "./digest.js";

const risk = (authority: string): AccountRisk => ({
  authority, at: 0, riskTier: "safe", level: "ok", equityUsd: 1, maintenanceMarginUsd: 0, bufferUsd: 1, positions: [],
  funding: { last24hUsd: 0, last7dUsd: 0, byMarket: [], projectedDailyUsd: 0, daysToEatBuffer: null },
});

function setup(watches: Watch[], failing = new Set<string>()) {
  const settings = new Map<number, ChatSettings>();
  const store: SettingsStore = {
    get: async (id) => ({ ...DEFAULT_CHAT_SETTINGS, ...settings.get(id) }),
    update: async (id, patch) => {
      const next = { ...DEFAULT_CHAT_SETTINGS, ...settings.get(id), ...patch };
      settings.set(id, next);
      return next;
    },
  };
  const ws: WatchStore = {
    list: async () => watches,
    listByChat: async (id) => watches.filter((w) => w.chatId === id),
    add: async () => {},
    remove: async () => true,
  };
  const rs = {
    getRisk: async (a: string) => {
      if (failing.has(a)) throw new Error("down");
      return risk(a);
    },
  } as unknown as RiskService;
  const sent: Digest[] = [];
  const sink: DigestSink = { sendDigest: async (d) => void sent.push(d) };
  return { store, ws, rs, sink, sent };
}

const w = (chatId: number, authority: string, demo = false): Watch => ({ chatId, authority, demo, createdAt: 1 });
const at = (iso: string) => Date.parse(iso);

describe("daily digest", () => {
  it("sends once per day at the chat's UTC hour, live wallets only", async () => {
    const { store, ws, rs, sink, sent } = setup([w(1, "A"), w(1, "demo:1", true), w(2, "demo:2", true)]);
    let now = at("2026-12-08T00:59:00Z");
    const d = startDigest({ watches: ws, risk: rs, settings: store, sink, clock: () => now, log: () => {} }, false);
    await d.tick();
    expect(sent).toHaveLength(0); // 00:59, default hour is 01 UTC
    now = at("2026-12-08T01:00:30Z");
    await d.tick();
    await d.tick();
    expect(sent).toHaveLength(1); // chat 2 has only a demo watch
    expect(sent[0]!.wallets.map((x) => x.authority)).toEqual(["A"]);
    now = at("2026-12-09T01:05:00Z");
    await d.tick();
    expect(sent).toHaveLength(2);
  });

  it("respects a custom hour and off", async () => {
    const { store, ws, rs, sink, sent } = setup([w(1, "A"), w(2, "B")]);
    await store.update(1, { digestHourUtc: 13 });
    await store.update(2, { digestHourUtc: null });
    const d = startDigest({ watches: ws, risk: rs, settings: store, sink, clock: () => at("2026-12-08T13:10:00Z"), log: () => {} }, false);
    await d.tick();
    expect(sent.map((x) => x.chatId)).toEqual([1]);
  });

  it("reports unreadable wallets instead of dropping the digest", async () => {
    const { store, ws, rs, sink, sent } = setup([w(1, "A"), w(1, "B")], new Set(["B"]));
    const d = startDigest({ watches: ws, risk: rs, settings: store, sink, clock: () => at("2026-12-08T01:00:00Z"), log: () => {} }, false);
    await d.tick();
    expect(sent[0]!.wallets).toHaveLength(1);
    expect(sent[0]!.failed).toEqual([{ authority: "B", label: undefined }]);
  });

  it("previews without marking the digest as sent", async () => {
    const { store, ws, rs, sink, sent } = setup([w(1, "A")]);
    const d = startDigest({ watches: ws, risk: rs, settings: store, sink, clock: () => at("2026-12-08T01:00:00Z"), log: () => {} }, false);
    expect((await d.preview(1)).wallets).toHaveLength(1);
    await d.tick();
    expect(sent).toHaveLength(1);
  });
});
