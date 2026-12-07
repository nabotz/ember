import { describe, expect, it, vi } from "vitest";
import type { AccountRisk, AlertEvent, AlertLevel, LiquidationEvent, PositionRisk } from "../core/types.js";
import type { RiskService, Watch } from "../core/ports.js";
import { createReplay } from "../data/replay-source.js";
import { createRiskService } from "../risk/service.js";
import { startAlertLoop, type AlertLoopOptions } from "./loop.js";
import { stepAlert, type AlertState } from "./machine.js";

const risk = (level: AlertLevel, positions: PositionRisk[] = [], at = 0): AccountRisk => ({
  authority: "W",
  at,
  riskTier: "safe",
  level,
  equityUsd: 100,
  maintenanceMarginUsd: 10,
  bufferUsd: 90,
  positions,
  funding: { last24hUsd: 0, last7dUsd: 0, byMarket: [], projectedDailyUsd: 0, daysToEatBuffer: null },
});

const position = (symbol: string, level: AlertLevel, subaccountIndex = 0): PositionRisk => ({
  symbol, level, subaccountIndex, side: "long", size: 1, entryPrice: 100, markPrice: 100,
  notionalUsd: 100, unrealizedPnlUsd: 0, liquidationPrice: 95, distancePct: 0.05, distanceSigma: null, vol24h: null,
});

const liquidation = (symbol: string, signature: string, timestamp: number, role = "liquidatee"): LiquidationEvent => ({
  symbol, signature, timestamp, role, kind: "market_order",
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
  it("stays quiet on the first reading of a watch even with a position in danger", () => {
    const out = stepAlert({
      prev: undefined,
      watchCreatedAt: 1,
      risk: { ...risk("danger"), positions: [position("SOL", "danger")] },
    });
    expect(out.events).toEqual([]);
  });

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
    const old = { timestamp: 1, symbol: "BTC", kind: "market_order", role: "liquidatee", signature: "a" };
    const fresh = { ...old, timestamp: 200, signature: "b" };
    expect(run(["ok", "ok", "ok"], [[old], [old], [fresh, old]])).toEqual(["liquidated:ok->critical"]);
  });

  it("resets when the watch is re-created (e.g. /demo restarted)", () => {
    const first = stepAlert({ prev: undefined, watchCreatedAt: 1, risk: risk("critical") });
    const restarted = stepAlert({ prev: first.state, watchCreatedAt: 2, risk: risk("ok") });
    expect(restarted.events).toEqual([]);
    expect(restarted.state.level).toBe("ok");
  });

  it("initializes liquidation history only on success and ignores pre-watch and pre-restart events", () => {
    const input = { watchCreatedAt: 10, processStartedAt: 20, risk: risk("ok", [position("SOL", "ok")], 40) };
    const failed = stepAlert({ ...input, prev: undefined });
    expect(failed.state.seenLiquidations).toBeUndefined();

    const history = [
      liquidation("BTC", "before-process", 15),
      liquidation("BTC", "process-start", 20),
      liquidation("BTC", "after-process", 21),
    ];
    const recovered = stepAlert({ ...input, prev: failed.state, liquidations: history });
    expect(recovered.state.seenLiquidations?.size).toBe(3);
    expect(recovered.events).toMatchObject([{ kind: "liquidated", position: undefined }]);

    const newWatch = stepAlert({ ...input, watchCreatedAt: 21, prev: undefined, liquidations: history });
    expect(newWatch.events).toEqual([]);
  });

  it("emits each unseen liquidation, using signature and symbol and filtering roles", () => {
    const sol = position("SOL", "ok");
    const eth = position("ETH", "ok");
    const input = { watchCreatedAt: 10, risk: risk("ok", [sol, eth], 40) };
    const history = [
      liquidation("SOL", "same-tx", 20),
      liquidation("ETH", "same-tx", 20, "backstop_liquidatee"),
      liquidation("SOL", "other-tx", 20, "adl_closed_long"),
      liquidation("BTC", "closed-short", 20, "adl_closed_short"),
      liquidation("BTC", "in-profit", 20, "adl_in_profit"),
      liquidation("SOL", "caller", 20, "adl_caller"),
      liquidation("SOL", "same-tx", 21),
    ];
    const first = stepAlert({ ...input, prev: undefined, liquidations: history });
    expect(first.events.map((e) => [e.kind, e.position])).toEqual([
      ["liquidated", sol], ["liquidated", eth], ["liquidated", sol], ["liquidated", undefined], ["liquidated", undefined],
    ]);
    const late = liquidation("ETH", "late", 19);
    const second = stepAlert({ ...input, prev: first.state, liquidations: [...history, late] });
    expect(second.events).toMatchObject([{ kind: "liquidated", position: eth }]);
  });

  it("coalesces escalations across positions even while the wallet remains critical", () => {
    const cross = position("SOL", "critical");
    const isolated = position("SOL", "warning", 1);
    const eth = position("ETH", "ok");
    const watchCreatedAt = 1;
    const first = stepAlert({ watchCreatedAt, prev: undefined, risk: risk("critical", [cross, isolated, eth]) });
    expect(first.events).toEqual([]); // first reading of a watch is quiet

    const rising = { ...isolated, level: "critical" } as const;
    const nextRisk = risk("critical", [cross, { ...eth, level: "danger" }, rising]);
    const next = stepAlert({ watchCreatedAt, prev: first.state, risk: nextRisk });
    expect(next.events).toMatchObject([{ kind: "level_up", level: "critical", previousLevel: "warning", position: rising }]);
    expect(stepAlert({ watchCreatedAt, prev: next.state, risk: nextRisk }).events).toEqual([]);
  });

  it("waits for warning on a new position, then alerts on a known position reaching watch", () => {
    const first = stepAlert({ prev: undefined, watchCreatedAt: 1, risk: risk("ok") });
    const newWatch = position("SOL", "watch");
    const next = stepAlert({ prev: first.state, watchCreatedAt: 1, risk: risk("watch", [newWatch]) });
    expect(next.events).toEqual([]);
    const warning = position("ETH", "warning");
    const after = stepAlert({ prev: next.state, watchCreatedAt: 1, risk: risk("warning", [newWatch, warning]) });
    expect(after.events).toMatchObject([{ kind: "level_up", level: "warning", position: warning }]);

    const calm = stepAlert({ prev: undefined, watchCreatedAt: 1, risk: risk("ok", [position("SOL", "ok")]) });
    expect(stepAlert({ prev: calm.state, watchCreatedAt: 1, risk: risk("watch", [newWatch]) }).events)
      .toMatchObject([{ kind: "level_up", level: "watch", position: newWatch }]);
  });

  it("silently applies a repeat escalation during cooldown while critical still alerts", () => {
    const take = (prev: AlertState | undefined, level: AlertLevel, at: number) => stepAlert({
      prev, watchCreatedAt: 1, risk: risk(level, [position("SOL", level)], at),
    });
    const danger = take(undefined, "danger", 15_000);
    const lower = take(danger.state, "warning", 30_000);
    expect(take(lower.state, "danger", 35_000).events).toEqual([]);
    const recovered = take(lower.state, "warning", 45_000);
    expect(recovered.events).toMatchObject([{ kind: "level_down", level: "warning", previousLevel: "danger" }]);
    const repeat = take(recovered.state, "danger", 60_000);
    expect(repeat.events).toEqual([]);
    expect(repeat.state.level).toBe("danger");
    expect(take(repeat.state, "critical", 75_000).events).toMatchObject([{ kind: "level_up", level: "critical" }]);
    expect(take(recovered.state, "danger", 645_000).events).toMatchObject([{ kind: "level_up", level: "danger" }]);
  });
});

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function testLoop(list: () => Watch[], getRisk: RiskService["getRisk"], overrides: Partial<AlertLoopOptions> = {}) {
  const send = vi.fn<AlertLoopOptions["sink"]["send"]>(async () => {});
  const loop = startAlertLoop({
    watches: {
      list: async () => list(), listByChat: async (chatId) => list().filter((w) => w.chatId === chatId),
      add: async () => {}, remove: async () => true,
    },
    risk: { getRisk, getLiquidations: async () => [], getPriceHistory: async () => [], analyze: async () => { throw new Error("unexpected analyze"); }, getFunding: async () => risk("ok").funding, whatIf: async () => { throw new Error("unexpected what-if"); } },
    sink: { send }, isDemo: () => false, intervalMs: 0, demoIntervalMs: 0, processStartedAt: 0, log: () => {},
    ...overrides,
  }, false);
  return { loop, send };
}

describe("alert loop delivery and polling", () => {
  const watch: Watch = { chatId: 1, authority: "W", demo: false, createdAt: 10 };

  it("retries a failed event on the next tick without resending earlier successful events", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      const reading = risk("ok", [position("SOL", "ok"), position("ETH", "ok")]);
      const getRisk = vi.fn(async () => reading);
      const { loop, send } = testLoop(() => [watch], getRisk, {
        intervalMs: 1_000,
        risk: {
          getRisk,
          getLiquidations: async () => [liquidation("SOL", "a", 20), liquidation("ETH", "b", 20)],
          getPriceHistory: async () => [], analyze: async () => { throw new Error("unexpected analyze"); },
          getFunding: async () => reading.funding,
          whatIf: async () => { throw new Error("unexpected what-if"); },
        },
      });
      send.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Telegram 429"));
      await loop.tick();
      clock.mockReturnValue(200);
      await loop.tick();
      clock.mockReturnValue(1_100);
      await loop.tick();
      expect(getRisk).toHaveBeenCalledTimes(2);
      expect(send.mock.calls.map(([, event]) => event.position?.symbol)).toEqual(["SOL", "ETH", "ETH"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("shares wallet fetches and samples other wallets while a slow fetch remains in flight", async () => {
    const slow = deferred();
    const queued = deferred();
    const watches = [
      { ...watch, authority: "slow" }, { ...watch, authority: "fast" },
      { ...watch, authority: "fast", chatId: 2 }, { ...watch, authority: "queued" },
    ];
    let active = 0;
    let maxActive = 0;
    const getRisk = vi.fn(async (authority: string) => {
      active++;
      maxActive = Math.max(maxActive, active);
      if (authority === "slow") await slow.promise;
      if (authority === "queued") queued.release();
      active--;
      return risk("ok");
    });
    const { loop } = testLoop(() => watches, getRisk, { concurrency: 2 });
    const first = loop.tick();
    try {
      await queued.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      await loop.tick();
      const sampled = getRisk.mock.calls.map(([authority]) => authority);
      expect(sampled.filter((a) => a === "slow")).toHaveLength(1);
      expect(sampled.filter((a) => a === "fast")).toHaveLength(2);
      expect(maxActive).toBe(2);
    } finally {
      slow.release();
      await first;
    }
  });

  it("discards alerts for a watch replaced while its fetch is in progress", async () => {
    let watches = [watch];
    const readingStarted = deferred();
    const readingReady = deferred();
    const getRisk = vi.fn<RiskService["getRisk"]>().mockResolvedValueOnce(risk("ok")).mockImplementationOnce(async () => {
      readingStarted.release();
      await readingReady.promise;
      return risk("critical");
    });
    const { loop, send } = testLoop(() => watches, getRisk);
    await loop.tick();
    const inFlight = loop.tick();
    await readingStarted.promise;
    watches = [{ ...watch, createdAt: watch.createdAt + 1 }];
    readingReady.release();
    await inFlight;
    expect(send).not.toHaveBeenCalled();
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

describe("muted chats", () => {
  it("advance state without sending, and send no backlog after unmute", async () => {
    let t = 1_000_000_000_000;
    const { source, demo } = createReplay({ clock: () => t });
    const authority = demo.start(9);
    const watch: Watch = { chatId: 9, authority, demo: true, createdAt: 1 };
    const sent: AlertEvent[] = [];
    let muted = true;
    const loop = startAlertLoop(
      {
        watches: { list: async () => [watch], listByChat: async () => [watch], add: async () => {}, remove: async () => true },
        risk: createRiskService(source),
        sink: { send: async (_c, e) => void sent.push(e) },
        isDemo: demo.isDemo,
        intervalMs: 0,
        demoIntervalMs: 0,
        isMuted: async () => muted,
      },
      false,
    );
    for (let s = 0; s <= 115; s += 5) {
      t = 1_000_000_000_000 + s * 1000;
      await loop.tick();
    }
    expect(sent).toEqual([]);
    muted = false;
    t = 1_000_000_000_000 + 116_000;
    await loop.tick();
    expect(sent).toEqual([]); // the critical escalation was consumed while muted
  });
});
