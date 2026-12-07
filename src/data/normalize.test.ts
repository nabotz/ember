import { describe, expect, it } from "vitest";
import markets from "../../fixtures/live/markets.json" with { type: "json" };
import traderState from "../../fixtures/live/trader-state.json" with { type: "json" };
import { realizedVol24h } from "../risk/volatility.js";
import {
  lotDecimalsFromMarkets,
  MarginUnavailableError,
  normalizeCandles,
  normalizeTraderState,
  type RawTraderState,
} from "./normalize.js";

const decimals = lotDecimalsFromMarkets(markets);
const raw = () => structuredClone(traderState) as unknown as RawTraderState;

describe("normalizeTraderState", () => {
  it("refuses to report risk when Phoenix has no margin for open positions (review #4)", () => {
    const r = raw();
    delete r.snapshot.subaccounts[0]!.margin;
    r.snapshot.subaccounts[0]!.marginError = "margin_unavailable";
    expect(() => normalizeTraderState(r, decimals, 0)).toThrow(MarginUnavailableError);
  });

  it("uses the exact quote basis for position PnL (review #14)", () => {
    const s = normalizeTraderState(raw(), decimals, 0).subaccounts[0]!;
    // Phoenix's subaccount uPnL is the sum of exact position PnLs.
    expect(s.positions[0]!.unrealizedPnlUsd).toBeCloseTo(s.unrealizedPnlUsd, 6);
  });

  it("reports portfolio value separately from effective collateral (review #12)", () => {
    const s = normalizeTraderState(raw(), decimals, 0).subaccounts[0]!;
    expect(s.portfolioValueUsd).toBeGreaterThan(0);
    expect(s.portfolioValueUsd).toBeGreaterThanOrEqual(s.effectiveCollateralUsd - 1e-9);
  });
});

describe("candles and volatility (review #18)", () => {
  const H = 3_600_000;
  const bar = (i: number, c: number, isFinal = true) => ({ time: i * H, markOpen: c, markHigh: c, markLow: c, markClose: c, isFinal });

  it("drops the still-forming bar", () => {
    expect(normalizeCandles([bar(0, 1), bar(1, 2, false)])).toHaveLength(1);
  });

  it("does not count a gap as one hourly return", () => {
    const flat = Array.from({ length: 30 }, (_, i) => bar(i, 100));
    // A 48h gap with a 10% jump across it must not register as volatility.
    const gapped = [...flat, bar(30 + 48, 110), ...Array.from({ length: 5 }, (_, i) => bar(79 + i, 110))];
    expect(realizedVol24h(normalizeCandles(gapped))).toBeCloseTo(0, 9);
  });
});

describe("stop-loss flag", () => {
  it("is false without stop-loss triggers and true with one", () => {
    expect(normalizeTraderState(raw(), decimals, 0).subaccounts[0]!.positions[0]!.hasStopLoss).toBe(false);
    const r = raw() as unknown as { snapshot: { subaccounts: { positions: { stopLossTriggers: unknown[] }[] }[] } };
    r.snapshot.subaccounts[0]!.positions[0]!.stopLossTriggers = [{ triggerPriceTicks: "20000" }];
    expect(normalizeTraderState(r as unknown as RawTraderState, decimals, 0).subaccounts[0]!.positions[0]!.hasStopLoss).toBe(true);
  });
});
