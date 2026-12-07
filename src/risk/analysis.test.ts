import { describe, expect, it } from "vitest";
import type { Candle, Position, Subaccount } from "../core/types.js";
import { buildBaseSnapshot, createReplay, SOL_FLUSH, scenarioFunding } from "../data/replay-source.js";
import { classExposure, correlations, fundingDrift, safetyPlan, stressTest, type AnalysisInput } from "./analysis.js";
import { applyShocks, estimateLiquidationPrice } from "./margin-model.js";
import { createRiskService } from "./service.js";

const now = 1_000_000_000_000;
// Demo account pushed close to liquidation: SOL down 19%.
const snapshot = applyShocks(buildBaseSnapshot(SOL_FLUSH, "demo:1", now), [{ symbol: "SOL", pct: -0.19 }]);
const sub = snapshot.subaccounts[0]!;
const sol = sub.positions.find((p) => p.symbol === "SOL")!;
const input: AnalysisInput = {
  snapshot,
  vols: { SOL: 0.06, ANT: 0.05 },
  funding: scenarioFunding(SOL_FLUSH, now),
  candles: {},
  classes: { SOL: "crypto", ANT: "equities" },
  now,
};
const worst = { symbol: "SOL", subaccountIndex: 0 };
const distance = (s: Subaccount, p: Position) => (p.markPrice - estimateLiquidationPrice(s, p)!) / p.markPrice;

describe("safetyPlan", () => {
  const plan = safetyPlan(input, worst)!;

  it("targets the watch boundary at 2.5σ", () => {
    expect(plan.targetSigma).toBe(2.5);
    expect(plan.targetDistancePct).toBeCloseTo(0.15, 9);
    expect(plan.currentDistancePct).toBeLessThan(plan.targetDistancePct);
  });

  it("the suggested deposit lands exactly on the target distance", () => {
    const after = { ...sub, effectiveCollateralUsd: sub.effectiveCollateralUsd + plan.addCollateralUsd };
    expect(distance(after, sol)).toBeCloseTo(plan.targetDistancePct, 6);
  });

  it("the suggested reduction lands on the target distance", () => {
    const f = plan.reduceFraction!;
    const reduced: Position = { ...sol, size: sol.size * (1 - f), maintenanceMarginUsd: sol.maintenanceMarginUsd * (1 - f) };
    const after: Subaccount = {
      ...sub,
      maintenanceMarginUsd: sub.maintenanceMarginUsd - f * sol.maintenanceMarginUsd,
      positions: sub.positions.map((p) => (p.symbol === "SOL" ? reduced : p)),
    };
    expect(distance(after, reduced)).toBeCloseTo(plan.targetDistancePct, 4);
  });

  it("asks for nothing when already safe", () => {
    const calm = safetyPlan({ ...input, snapshot: buildBaseSnapshot(SOL_FLUSH, "demo:1", now) }, worst)!;
    expect(calm.addCollateralUsd).toBe(0);
    expect(calm.reduceFraction).toBe(0);
  });
});

describe("stressTest", () => {
  const rows = stressTest(input);

  it("gets worse as the adverse move grows", () => {
    const buffers = rows.slice(0, 3).map((r) => r.bufferUsd);
    expect(buffers[0]).toBeGreaterThan(buffers[1]!);
    expect(buffers[1]).toBeGreaterThan(buffers[2]!);
  });

  it("includes class scenarios only for classes held, and up-moves only for shorts", () => {
    const labels = rows.map((r) => r.label);
    expect(labels).toContain("Crypto −10%");
    expect(labels).toContain("Equities −5%");
    expect(labels).not.toContain("Crypto +10%"); // SOL is long
    expect(labels).not.toContain("Commodities −5%");
  });

  it("reports SOL as liquidated when a scenario crosses maintenance", () => {
    expect(rows.find((r) => r.label === "Crypto −20%")!.liquidated).toContain("SOL");
  });
});

describe("fundingDrift", () => {
  it("moves a paying long's liquidation price toward mark", () => {
    const d = fundingDrift(input, worst)!;
    expect(d.perDayUsd).toBeLessThan(0);
    expect(d.liqIn7d).toBeGreaterThan(d.liqNow);
  });
});

describe("correlations and exposure", () => {
  const H = 3_600_000;
  const series = (f: (i: number) => number): Candle[] =>
    Array.from({ length: 100 }, (_, i) => ({ t: i * H, o: 1, h: 1, l: 1, c: f(i) }));
  const wave = (i: number) => 100 * Math.exp(0.01 * Math.sin(i * 1.7) + 0.003 * i);

  it("flags same-side correlated markets as concentrating and opposite sides as hedging", () => {
    const candles = { SOL: series(wave), ANT: series(wave) };
    const [pair] = correlations({ ...input, candles });
    expect(pair!.rho).toBeCloseTo(1, 6);
    expect(pair!.effect).toBe("hedges"); // SOL long, ANT short, moving together
  });

  it("sums notional by class and side", () => {
    const e = classExposure(input);
    expect(e.find((x) => x.assetClass === "crypto")!.longUsd).toBeCloseTo(sol.notionalUsd, 6);
    expect(e.find((x) => x.assetClass === "equities")!.shortUsd).toBeGreaterThan(0);
  });
});

describe("RiskService.analyze on the demo replay", () => {
  it("returns every section", async () => {
    let t = now;
    const { source, demo } = createReplay({ clock: () => t });
    const risk = createRiskService(source);
    const a = demo.start(5);
    t += 100_000;
    const r = await risk.analyze(a);
    expect(r.stress.length).toBeGreaterThanOrEqual(4);
    expect(r.safety!.symbol).toBe("SOL");
    expect(r.safety!.addCollateralUsd).toBeGreaterThan(0);
    expect(r.fundingDrift).not.toBeNull();
    expect(r.exposure.map((x) => x.assetClass).sort()).toEqual(["crypto", "equities"]);
  });
});
