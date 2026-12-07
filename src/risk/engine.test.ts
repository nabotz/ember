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
import { summarizeFunding } from "./funding.js";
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

describe("past-liquidation readings (review #15)", () => {
  it("keeps the distance signed once mark is beyond liquidation", () => {
    const ant = assessRisk({ snapshot, vols: { ANT: vol }, funding, now }).positions[0]!;
    const shocked = applyShocks(snapshot, [{ symbol: "ANT", pct: ant.liquidationPrice! / ant.markPrice - 1 + 0.02 }]);
    const after = assessRisk({ snapshot: shocked, vols: { ANT: vol }, funding, now }).positions[0]!;
    expect(after.distancePct!).toBeLessThan(0);
    expect(after.level).toBe("critical");
  });
});

describe("funding summary", () => {
  const h = 3_600_000;
  const now = 100 * h;
  const pay = (hoursAgo: number, amountUsd: number, symbol = "SOL", ratePctHourly = 0.01): FundingPayment => ({
    timestamp: now - hoursAgo * h,
    symbol,
    amountUsd,
    ratePctHourly,
    side: "long",
    size: 1,
  });

  it("splits realized funding into 24h and 7d windows", () => {
    const f = summarizeFunding([pay(1, -0.5), pay(2, -0.4), pay(30, -1), pay(200, -99), pay(-1, -5)], now, []);
    expect(f.last24hUsd).toBeCloseTo(-0.9);
    expect(f.last7dUsd).toBeCloseTo(-1.9);
    expect(f.projectedDailyUsd).toBe(0); // nothing open
  });

  it("projects the current side, not the historical one (review #8)", () => {
    // History: a long that paid. Now: an equal short at the same positive rate receives.
    const f = summarizeFunding([pay(1, -2)], now, [
      { bufferUsd: 100, positions: [{ symbol: "SOL", side: "short", notionalUsd: 1000 }] },
    ]);
    expect(f.projectedDailyUsd).toBeCloseTo(1000 * 0.0001 * 24); // +$2.40/day
    expect(f.daysToEatBuffer).toBeNull();
  });

  it("uses every open market's latest rate, even if settled a second apart (review #8)", () => {
    const f = summarizeFunding([pay(1, -1, "SOL", 0.01), { ...pay(1, 1, "ANT", 0.01), timestamp: now - h + 1000 }], now, [
      {
        bufferUsd: 100,
        positions: [
          { symbol: "SOL", side: "long", notionalUsd: 1000 },
          { symbol: "ANT", side: "short", notionalUsd: 500 },
        ],
      },
    ]);
    expect(f.projectedDailyUsd).toBeCloseTo((-1000 + 500) * 0.0001 * 24);
  });

  it("takes runway from the first subaccount to run out, not the pooled buffer (review #9)", () => {
    const f = summarizeFunding([pay(1, -1, "SOL", 0.1)], now, [
      { bufferUsd: 10, positions: [{ symbol: "SOL", side: "long", notionalUsd: 1000 }] }, // pays $24/day
      { bufferUsd: 100, positions: [{ symbol: "XYZ", side: "long", notionalUsd: 1000 }] }, // no rate known
    ]);
    expect(f.projectedDailyUsd).toBeCloseTo(-24);
    expect(f.daysToEatBuffer!).toBeCloseTo(10 / 24);
  });

  it("does not project markets whose rate is stale or unknown", () => {
    const f = summarizeFunding([pay(5, -1)], now, [
      { bufferUsd: 10, positions: [{ symbol: "SOL", side: "long", notionalUsd: 1000 }] },
    ]);
    expect(f.projectedDailyUsd).toBe(0);
  });

  it("revalues the projection at the current notional (review #19)", async () => {
    const { createReplay } = await import("../data/replay-source.js");
    const { createRiskService } = await import("./service.js");
    let t = 1_000_000_000_000;
    const { source, demo } = createReplay({ clock: () => t });
    const risk = createRiskService(source);
    const a = demo.start(1);
    const start = (await risk.getFunding(a)).projectedDailyUsd;
    t += 115_000; // SOL down ~23.5%
    const trough = (await risk.getFunding(a)).projectedDailyUsd;
    expect(trough).not.toBeCloseTo(start, 3);
  });
});
