import { describe, expect, it } from "vitest";
import antCandles from "../../fixtures/live/candles-1h.ANT.json" with { type: "json" };
import fundingHourly from "../../fixtures/live/funding-hourly.json" with { type: "json" };
import markets from "../../fixtures/live/markets.json" with { type: "json" };
import traderState from "../../fixtures/live/trader-state.json" with { type: "json" };
import {
  lotDecimalsFromMarkets,
  normalizeCandles,
  normalizeFunding,
  normalizeTraderState,
  type RawTraderState,
} from "../data/normalize.js";
import { assessRisk, distanceLevel } from "./engine.js";
import { applyShocks } from "./margin-model.js";
import { realizedVol24h } from "./volatility.js";
import type { FundingPayment } from "../core/types.js";

const funding = normalizeFunding(fundingHourly.events);
const now = Math.max(...funding.map((f) => f.timestamp)) + 60_000;
const snapshot = normalizeTraderState(traderState as unknown as RawTraderState, lotDecimalsFromMarkets(markets), now);
const vol = realizedVol24h(normalizeCandles(antCandles.bars));

describe("realizedVol24h", () => {
  it("gives a plausible daily vol for ANT", () => {
    expect(vol).not.toBeNull();
    expect(vol!).toBeGreaterThan(0.005);
    expect(vol!).toBeLessThan(0.5);
  });
  it("needs at least a day of bars", () => {
    expect(realizedVol24h([{ t: 0, o: 1, h: 1, l: 1, c: 1 }])).toBeNull();
  });
});

describe("distanceLevel", () => {
  it.each([
    [0.01, 10, "critical"], // hard floor beats sigma
    [0.05, 0.5, "critical"],
    [0.05, 1.2, "danger"],
    [0.05, 2, "warning"],
    [0.05, 3, "watch"],
    [0.05, 6, "ok"],
    [0.04, null, "danger"],
    [0.15, null, "watch"],
    [0.5, null, "ok"],
  ] as const)("pct %s sigma %s -> %s", (pct, sigma, level) => {
    expect(distanceLevel(pct, sigma)).toBe(level);
  });
  it("no liquidation price is ok", () => expect(distanceLevel(null, null)).toBe("ok"));
});

describe("assessRisk on the live wallet", () => {
  const risk = assessRisk({ snapshot, vols: { ANT: vol }, funding, now });
  const ant = risk.positions[0]!;

  it("computes the short's distance to liquidation upward", () => {
    expect(ant.distancePct!).toBeCloseTo((ant.liquidationPrice! - ant.markPrice) / ant.markPrice, 6);
    expect(ant.distanceSigma!).toBeCloseTo(ant.distancePct! / vol!, 6);
    expect(risk.riskTier).toBe("safe");
  });

  it("sums buffer as effective collateral minus maintenance", () => {
    const sub = snapshot.subaccounts[0]!;
    expect(risk.bufferUsd).toBeCloseTo(sub.effectiveCollateralUsd - sub.maintenanceMarginUsd, 6);
  });

  it("escalates to critical as ANT rallies toward liquidation", () => {
    const pct = ant.liquidationPrice! / ant.markPrice - 1 - 0.005;
    const shocked = applyShocks(snapshot, [{ symbol: "ANT", pct }]);
    const after = assessRisk({ snapshot: shocked, vols: { ANT: vol }, funding, now });
    expect(after.level).toBe("critical");
    expect(after.positions[0]!.distancePct!).toBeLessThan(0.01);
  });
});

describe("funding summary", () => {
  const h = 3_600_000;
  const pay = (hoursAgo: number, amountUsd: number, symbol = "SOL"): FundingPayment => ({
    timestamp: 100 * h - hoursAgo * h,
    symbol,
    amountUsd,
    ratePctHourly: 0.001,
    side: "long",
    size: 1,
  });

  it("splits 24h/7d, projects the latest hour, and estimates buffer burn", () => {
    const risk = assessRisk({
      snapshot: { ...snapshot, subaccounts: [] },
      vols: {},
      funding: [pay(1, -0.5), pay(2, -0.4), pay(30, -1), pay(200, -99)],
      now: 100 * h,
    });
    expect(risk.funding.last24hUsd).toBeCloseTo(-0.9);
    expect(risk.funding.last7dUsd).toBeCloseTo(-1.9);
    // SOL is not an open position in this empty snapshot: no projection.
    expect(risk.funding.projectedDailyUsd).toBe(0);
  });

  it("projects only open markets", () => {
    const risk = assessRisk({ snapshot, vols: {}, funding: [pay(1, -0.5, "ANT")], now: 100 * h });
    expect(risk.funding.projectedDailyUsd).toBeCloseTo(-12);
    expect(risk.funding.daysToEatBuffer!).toBeCloseTo(risk.bufferUsd / 12);
  });
});
