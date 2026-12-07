import { describe, expect, it } from "vitest";
import { levelRank } from "../risk/engine.js";
import { createRiskService } from "../risk/service.js";
import { buildBaseSnapshot, createReplay, pathAt, SOL_FLUSH } from "./replay-source.js";

describe("pathAt", () => {
  const path: [number, number][] = [[0, 0], [10, -0.1], [20, 0]];
  it("interpolates and clamps", () => {
    expect(pathAt(path, -5)).toBe(0);
    expect(pathAt(path, 5)).toBeCloseTo(-0.05);
    expect(pathAt(path, 15)).toBeCloseTo(-0.05);
    expect(pathAt(path, 99)).toBe(0);
  });
});

describe("SOL flush scenario", () => {
  it("starts with SOL liquidation at the target distance", () => {
    const snap = buildBaseSnapshot(SOL_FLUSH, "demo:1", 0);
    const sol = snap.subaccounts[0]!.positions.find((p) => p.symbol === "SOL")!;
    expect((sol.markPrice - sol.liquidationPrice!) / sol.markPrice).toBeCloseTo(0.26, 6);
    expect(snap.subaccounts[0]!.riskTier).toBe("safe");
  });

  it("escalates to critical mid-scenario and recovers by the end", async () => {
    let t = 1_000_000_000_000;
    const { source, demo } = createReplay({ clock: () => t });
    const risk = createRiskService(source);
    const authority = demo.start(42);
    expect(demo.isDemo(authority)).toBe(true);

    const levels: string[] = [];
    for (const s of [0, 25, 50, 75, 100, 115, 150, 180]) {
      t = 1_000_000_000_000 + s * 1000;
      levels.push((await risk.getRisk(authority)).level);
    }
    expect(levels[0]).not.toBe("critical");
    expect(levels[5]).toBe("critical");
    expect(levelRank(levels.at(-1) as never)).toBeLessThan(levelRank("danger"));
    // Never jumps straight from calm to critical: the ladder is visible in the demo.
    expect(new Set(levels).size).toBeGreaterThanOrEqual(3);
  });

  it("long SOL pays funding and short ANT receives it", async () => {
    const { source, demo } = createReplay({ clock: () => 1_000_000_000_000 });
    const r = await createRiskService(source).getFunding(demo.start(1));
    const sol = r.byMarket.find((m) => m.symbol === "SOL")!;
    const ant = r.byMarket.find((m) => m.symbol === "ANT")!;
    expect(sol.last7dUsd).toBeLessThan(0);
    expect(ant.last7dUsd).toBeGreaterThan(0);
  });

  it("unknown sessions show the finished state", async () => {
    const { source } = createReplay({ clock: () => 1_000_000_000_000 });
    const r = await createRiskService(source).getRisk("demo:999");
    expect(r.level).not.toBe("critical");
  });
});

describe("replay price history", () => {
  it("returns the scenario path so far, ending at the current mark", async () => {
    let t = 1_000_000_000_000;
    const { source, demo } = createReplay({ clock: () => t });
    const risk = createRiskService(source);
    const a = demo.start(3);
    t += 60_000;
    const path = await risk.getPriceHistory(a, "SOL");
    const sol = (await risk.getRisk(a)).positions.find((p) => p.symbol === "SOL")!;
    expect(path.length).toBeGreaterThan(10);
    expect(path.at(-1)!.price).toBeCloseTo(sol.markPrice, 6);
    expect(path[0]!.price).toBeGreaterThan(path.at(-1)!.price); // SOL is falling at t=60s
    expect(await risk.getPriceHistory(a, "NOPE")).toEqual([]);
  });
});
