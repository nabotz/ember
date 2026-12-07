import { describe, expect, it } from "vitest";
import type { AccountRisk, AlertEvent, AlertLevel, LiquidationEvent } from "../core/types.js";
import type { Watch } from "../core/ports.js";
import { createReplay } from "../data/replay-source.js";
import { createRiskService } from "../risk/service.js";
import { startAlertLoop } from "./loop.js";
import { stepAlert, type AlertState } from "./machine.js";

const risk = (level: AlertLevel): AccountRisk => ({
  authority: "W",
  at: 0,
  riskTier: "safe",
  level,
  equityUsd: 100,
  maintenanceMarginUsd: 10,
  bufferUsd: 90,
  positions: [],
  funding: { last24hUsd: 0, last7dUsd: 0, byMarket: [], projectedDailyUsd: 0, daysToEatBuffer: null },
});

function run(levels: AlertLevel[], liqs?: LiquidationEvent[][]) {
  let state: AlertState | undefined;
  const fired: string[] = [];
  levels.forEach((l, i) => {
    const out = stepAlert({ prev: state, watchCreatedAt: 1, risk: risk(l), liquidations: liqs?.[i] });
    state = out.state;
    fired.push(...out.events.map((e) => `${e.kind}:${e.previousLevel}->${e.level}`));
  });
  return fired;
}

describe("stepAlert", () => {
  it("is quiet on the first reading, even when already bad", () => {
    expect(run(["danger"])).toEqual([]);
  });

  it("fires once per escalation", () => {
    expect(run(["ok", "watch", "watch", "danger", "danger", "critical"])).toEqual([
      "level_up:ok->watch",
      "level_up:watch->danger",
      "level_up:danger->critical",
    ]);
  });

  it("needs two lower readings to confirm a recovery", () => {
    expect(run(["ok", "danger", "warning", "danger", "warning", "warning"])).toEqual([
      "level_up:ok->danger",
      "level_down:danger->warning",
    ]);
  });

  it("does not announce recoveries from watch", () => {
    expect(run(["ok", "watch", "ok", "ok"])).toEqual(["level_up:ok->watch"]);
  });

  it("fires on a new liquidation but not on old history", () => {
    const old = { timestamp: 100, symbol: "BTC", kind: "market_order", role: "liquidatee", signature: "a" };
    const fresh = { ...old, timestamp: 200, signature: "b" };
    expect(run(["ok", "ok", "ok"], [[old], [old], [fresh, old]])).toEqual(["liquidated:ok->critical"]);
  });

  it("resets when the watch is re-created (e.g. /demo restarted)", () => {
    const first = stepAlert({ prev: undefined, watchCreatedAt: 1, risk: risk("critical") });
    const restarted = stepAlert({ prev: first.state, watchCreatedAt: 2, risk: risk("ok") });
    expect(restarted.events).toEqual([]);
    expect(restarted.state.level).toBe("ok");
  });
});

describe("alert loop over the demo replay", () => {
  it("delivers the escalation ladder and a recovery", async () => {
    let t = 1_000_000_000_000;
    const { source, demo } = createReplay({ clock: () => t });
    const authority = demo.start(7);
    const watch: Watch = { chatId: 7, authority, demo: true, createdAt: 1 };
    const sent: AlertEvent[] = [];
    const loop = startAlertLoop(
      {
        watches: { list: async () => [watch], listByChat: async () => [watch], add: async () => {}, remove: async () => true },
        risk: createRiskService(source),
        sink: { send: async (_chat, e) => void sent.push(e) },
        isDemo: demo.isDemo,
        intervalMs: 0,
        demoIntervalMs: 0,
      },
      false,
    );
    for (let s = 0; s <= 180; s += 5) {
      t = 1_000_000_000_000 + s * 1000;
      await loop.tick();
    }
    const kinds = sent.map((e) => `${e.kind}:${e.level}`);
    expect(kinds).toContain("level_up:critical");
    expect(kinds.filter((k) => k.startsWith("level_up")).length).toBeGreaterThanOrEqual(3);
    expect(kinds.some((k) => k.startsWith("level_down"))).toBe(true);
    expect(sent.every((e) => e.position?.symbol === "SOL")).toBe(true);
  });
});
