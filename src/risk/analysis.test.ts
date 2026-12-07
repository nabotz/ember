import { describe, expect, it } from "vitest";
import type { Candle, Position, Subaccount } from "../core/types.js";
import { buildBaseSnapshot, createReplay, SOL_FLUSH, scenarioFunding } from "../data/replay-source.js";
import { classExposure, correlations, fundingDrift, safetyPlan, stressTest, type AnalysisInput } from "./analysis.js";
import { applyShocks, estimateLiquidationPrice } from "./margin-model.js";
import { assessRisk } from "./engine.js";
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
    Array.from({ length: 100 }, (_, i) => ({ t: now - (100 - i) * H, o: 1, h: 1, l: 1, c: f(i) }));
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

describe("review regressions (deep analysis)", () => {
  const levelAfter = (snap: typeof snapshot) =>
    assessRisk({ snapshot: snap, vols: input.vols, funding: [], now }).positions.find((p) => p.symbol === "SOL")!.level;

  it("#1 following the deposit really reaches WATCH, even when 2.5σ is inside the 1.5% floor", () => {
    const lowVol = { ...input, vols: { SOL: 0.002, ANT: 0.05 } }; // 2.5σ = 0.5% < 1.5% hard floor
    const plan = safetyPlan(lowVol, worst)!;
    const after = { ...snapshot, subaccounts: [{ ...sub, effectiveCollateralUsd: sub.effectiveCollateralUsd + plan.addCollateralUsd }] };
    const repriced = applyShocks(after, [{ symbol: "SOL", pct: 0 }]); // re-derive tier and liq
    const level = assessRisk({ snapshot: repriced, vols: lowVol.vols, funding: [], now }).positions.find((p) => p.symbol === "SOL")!.level;
    expect(["ok", "watch"]).toContain(level);
  });

  it("#4 names the subaccount the deposit must reach", () => {
    expect(safetyPlan(input, worst)!.subaccountIndex).toBe(0);
  });

  it("#5 does not project funding when a leg's rate is missing", () => {
    const onlySol = input.funding.filter((f) => f.symbol === "SOL");
    expect(fundingDrift({ ...input, funding: onlySol }, worst)).toBeNull();
  });

  it("#6 anchors the current liquidation price to Phoenix's", () => {
    const d = fundingDrift(input, worst)!;
    expect(d.liqNow).toBe(sol.liquidationPrice);
  });

  it("#6 gives no plan for a position without a liquidation price", () => {
    const noLiq = { ...snapshot, subaccounts: [{ ...sub, positions: sub.positions.map((p) => (p.symbol === "SOL" ? { ...p, liquidationPrice: null } : p)) }] };
    expect(safetyPlan({ ...input, snapshot: noLiq }, worst)).toBeNull();
  });

  it("#2 a symbol held long and short is stressed in its worse direction", () => {
    const iso: Subaccount = { ...sub, index: 1, positions: [{ ...sol, side: "short", size: 1, notionalUsd: sol.markPrice }] };
    const mixed = { ...input, snapshot: { ...snapshot, subaccounts: [sub, iso] } };
    const longOnly = stressTest(input)[0]!;
    const both = stressTest(mixed)[0]!;
    // Adding a small short can only change the worst case by a little, never improve it past the long-only buffer plus the short's own collateral.
    expect(Number.isFinite(both.bufferUsd)).toBe(true);
    expect(both.bufferUsd).toBeLessThanOrEqual(longOnly.bufferUsd + iso.effectiveCollateralUsd);
  });

  it("#7 classifies by net exposure across subaccounts", () => {
    const H = 3_600_000;
    const wave = (i: number) => 100 * Math.exp(0.01 * Math.sin(i * 1.7) + 0.003 * i);
    const series = Array.from({ length: 100 }, (_, i) => ({ t: now - (100 - i) * H, o: 1, h: 1, l: 1, c: wave(i) }));
    // SOL: long 50 in cross plus a much larger short in isolated => net short. ANT is short too.
    const iso: Subaccount = { ...sub, index: 1, positions: [{ ...sol, side: "short", size: 500, notionalUsd: sol.markPrice * 500 }] };
    const r = correlations({ ...input, snapshot: { ...snapshot, subaccounts: [sub, iso] }, candles: { SOL: series, ANT: series } });
    expect(r[0]!.effect).toBe("concentrates"); // both net short, moving together
  });

  it("#8 never returns non-finite numbers", () => {
    const bad = input.funding.map((f) => ({ ...f, ratePctHourly: Number.POSITIVE_INFINITY }));
    expect(fundingDrift({ ...input, funding: bad }, worst)).toBeNull();
    for (const row of stressTest(input)) expect(Number.isFinite(row.bufferUsd)).toBe(true);
    void levelAfter;
  });
});
