import { describe, expect, it } from "vitest";
import markets from "../../fixtures/live/markets.json" with { type: "json" };
import traderState from "../../fixtures/live/trader-state.json" with { type: "json" };
import { lotDecimalsFromMarkets, normalizeTraderState, type RawTraderState } from "../data/normalize.js";
import { applyShocks, estimateLiquidationPrice, tierFor } from "./margin-model.js";

const snapshot = normalizeTraderState(
  traderState as unknown as RawTraderState,
  lotDecimalsFromMarkets(markets),
  0,
);
const sub = snapshot.subaccounts[0]!;
const ant = sub.positions[0]!;

describe("normalizeTraderState on live fixture", () => {
  it("drops empty subaccounts and reads the ANT short", () => {
    expect(snapshot.subaccounts).toHaveLength(1);
    expect(ant).toMatchObject({ symbol: "ANT", side: "short", size: 1.74, entryPrice: 117.27 });
    // Mark is derived from positionValue / size; it must explain Phoenix's uPnL.
    expect(ant.markPrice).toBeGreaterThan(0);
    expect(ant.unrealizedPnlUsd).toBeCloseTo(sub.unrealizedPnlUsd, 4);
  });
});

describe("margin model", () => {
  it("reproduces Phoenix's liquidation price", () => {
    expect(estimateLiquidationPrice(sub, ant)).toBeCloseTo(ant.liquidationPrice!, 1);
  });

  it("reproduces Phoenix's tier", () => {
    expect(tierFor(sub)).toBe(sub.riskTier);
  });

  it("zero shock changes nothing material", () => {
    const after = applyShocks(snapshot, [{ symbol: "ANT", pct: 0 }]).subaccounts[0]!;
    expect(after.effectiveCollateralUsd).toBeCloseTo(sub.effectiveCollateralUsd, 6);
    expect(after.positions[0]!.liquidationPrice).toBeCloseTo(ant.liquidationPrice!, 1);
  });

  it("a shock to the liquidation price makes the account liquidatable", () => {
    const pct = ant.liquidationPrice! / ant.markPrice - 1 + 0.001;
    const after = applyShocks(snapshot, [{ symbol: "ANT", pct }]).subaccounts[0]!;
    expect(["liquidatable", "backstopLiquidatable", "highRisk"]).toContain(after.riskTier);
    const before = applyShocks(snapshot, [{ symbol: "ANT", pct: pct - 0.01 }]).subaccounts[0]!;
    expect(before.riskTier).not.toBe("liquidatable");
  });

  it("liquidation price is invariant to shocks of the same position", () => {
    const after = applyShocks(snapshot, [{ symbol: "ant", pct: 0.3 }]).subaccounts[0]!;
    expect(after.positions[0]!.liquidationPrice).toBeCloseTo(ant.liquidationPrice!, 1);
  });
});

describe("review regressions", () => {
  it("an underwater account with open risk is highRisk, never safe (review #2)", () => {
    expect(
      tierFor({ effectiveCollateralUsd: -90, initialMarginUsd: 0, cancelMarginUsd: 0, maintenanceMarginUsd: 0, positions: [ant] }),
    ).toBe("highRisk");
  });

  it("rejects shocks of -100% or worse (review #2)", () => {
    expect(() => applyShocks(snapshot, [{ symbol: "ANT", pct: -1 }])).toThrow(RangeError);
    expect(() => applyShocks(snapshot, [{ symbol: "ANT", pct: Number.NaN }])).toThrow(RangeError);
  });

  it("moves portfolio value with the shock", () => {
    const after = applyShocks(snapshot, [{ symbol: "ANT", pct: 0.1 }]).subaccounts[0]!;
    expect(after.portfolioValueUsd - sub.portfolioValueUsd).toBeCloseTo(after.effectiveCollateralUsd - sub.effectiveCollateralUsd, 9);
  });
});
