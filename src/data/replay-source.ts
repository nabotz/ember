// Replay DataSource for /demo. Each chat gets its own scenario clock; the
// account is a sample cross-margin portfolio built from real Phoenix market
// data (mark prices, leverage tiers, hourly candles, funding rates), driven
// along a scripted price path through the same margin model as what-if.
import solCandles from "../../fixtures/live/candles-1h.SOL.json" with { type: "json" };
import antCandles from "../../fixtures/live/candles-1h.ANT.json" with { type: "json" };
import solRates from "../../fixtures/live/funding-rates.SOL.json" with { type: "json" };
import antRates from "../../fixtures/live/funding-rates.ANT.json" with { type: "json" };
import solMark from "../../fixtures/live/mark-price.SOL.json" with { type: "json" };
import antMark from "../../fixtures/live/mark-price.ANT.json" with { type: "json" };
import markets from "../../fixtures/live/markets.json" with { type: "json" };
import type { DataSource, DemoControl } from "../core/ports.js";
import type { AccountSnapshot, Candle, FundingPayment, Position, PricePoint, Side, Subaccount } from "../core/types.js";
import { applyShocks, estimateLiquidationPrice, tierFor } from "../risk/margin-model.js";
import { assetClassesFromMarkets, normalizeCandles } from "./normalize.js";

const HOUR = 3_600_000;
const MAINTENANCE_OF_INITIAL = 0.5;
const CANCEL_OF_INITIAL = 0.75;

interface ScenarioLeg {
  symbol: string;
  side: Side;
  size: number;
  entryPrice: number;
  markPrice: number;
  maxLeverage: number;
  /** Hourly funding rates in percent, oldest first. */
  rates: { timestamp: number; ratePct: number }[];
  candles: Candle[];
  /** Keyframes [seconds from start, price change vs start]. */
  path: [number, number][];
}

export interface Scenario {
  name: string;
  durationMs: number;
  legs: ScenarioLeg[];
  /** Initial distance to liquidation of the leg that drives the story. */
  target: { symbol: string; distancePct: number };
}

const rates = (r: { rates: { timestamp: number; fundingRatePercentage: string }[] }) =>
  r.rates.map((x) => ({ timestamp: x.timestamp * 1000, ratePct: Number(x.fundingRatePercentage) }));

/**
 * "SOL flush": a 24-hour SOL crash compressed into three minutes. A SOL long
 * starts ~26% (about 4 sigma) from liquidation, SOL slides 23.5%
 * (ok -> watch -> warning -> danger -> critical), then bounces back to watch.
 * A small ANT short rides along and stays safe.
 */
export const SOL_FLUSH: Scenario = {
  name: "SOL flush",
  durationMs: 180_000,
  target: { symbol: "SOL", distancePct: 0.26 },
  legs: [
    {
      symbol: "SOL",
      side: "long",
      size: 50,
      entryPrice: 63.4,
      markPrice: solMark.markPrice.price,
      maxLeverage: 25,
      rates: rates(solRates),
      candles: normalizeCandles(solCandles.bars),
      path: [[0, 0], [25, -0.05], [50, -0.1], [75, -0.15], [100, -0.19], [115, -0.235], [130, -0.22], [150, -0.15], [180, -0.1]],
    },
    {
      symbol: "ANT",
      side: "short",
      size: 1.74,
      entryPrice: 117.27,
      markPrice: antMark.markPrice.price,
      maxLeverage: 20,
      rates: rates(antRates),
      candles: normalizeCandles(antCandles.bars),
      path: [[0, 0], [60, 0.004], [120, -0.003], [180, 0.002]],
    },
  ],
};

export function pathAt(path: [number, number][], seconds: number): number {
  const first = path[0]!;
  if (seconds <= first[0]) return first[1];
  for (let i = 1; i < path.length; i++) {
    const [t1, v1] = path[i]!;
    const [t0, v0] = path[i - 1]!;
    if (seconds <= t1) return v0 + ((v1 - v0) * (seconds - t0)) / (t1 - t0);
  }
  return path.at(-1)![1];
}

/** Builds the t=0 account, solving collateral so the target leg starts at its target distance. */
export function buildBaseSnapshot(scenario: Scenario, authority: string, takenAt: number): AccountSnapshot {
  const positions: Position[] = scenario.legs.map((l) => {
    const notionalUsd = l.size * l.markPrice;
    const initialMarginUsd = notionalUsd / l.maxLeverage;
    return {
      symbol: l.symbol,
      side: l.side,
      size: l.size,
      entryPrice: l.entryPrice,
      markPrice: l.markPrice,
      notionalUsd,
      unrealizedPnlUsd: (l.side === "long" ? 1 : -1) * l.size * (l.markPrice - l.entryPrice),
      initialMarginUsd,
      maintenanceMarginUsd: initialMarginUsd * MAINTENANCE_OF_INITIAL,
      liquidationPrice: null,
      // Part of the story: the leveraged SOL long has no stop-loss.
      hasStopLoss: false,
    };
  });
  const im = positions.reduce((a, p) => a + p.initialMarginUsd, 0);
  const mm = positions.reduce((a, p) => a + p.maintenanceMarginUsd, 0);
  const upnl = positions.reduce((a, p) => a + p.unrealizedPnlUsd, 0);

  // Solve EC from the liquidation-price equation for the target leg.
  const t = positions.find((p) => p.symbol === scenario.target.symbol)!;
  const s = t.side === "long" ? 1 : -1;
  const liq = t.markPrice * (1 - s * scenario.target.distancePct);
  const ec = mm - (liq - t.markPrice) * (s * t.size - t.maintenanceMarginUsd / t.markPrice);

  const sub: Subaccount = {
    index: 0,
    collateralUsd: ec - upnl,
    portfolioValueUsd: ec,
    effectiveCollateralUsd: ec,
    initialMarginUsd: im,
    cancelMarginUsd: im * CANCEL_OF_INITIAL,
    maintenanceMarginUsd: mm,
    unrealizedPnlUsd: upnl,
    unsettledFundingUsd: 0,
    riskState: "healthy",
    riskTier: "safe",
    positions,
  };
  sub.riskTier = tierFor(sub);
  sub.positions = positions.map((p) => ({ ...p, liquidationPrice: estimateLiquidationPrice(sub, p) }));
  return { authority, slot: 0, takenAt, subaccounts: [sub] };
}

/** Funding history implied by the scenario legs over the real hourly rates, ending at `now`. */
export function scenarioFunding(scenario: Scenario, now: number): FundingPayment[] {
  const lastHour = Math.floor(now / HOUR) * HOUR;
  return scenario.legs.flatMap((l) => {
    const shift = lastHour - (l.rates.at(-1)?.timestamp ?? lastHour);
    return l.rates.map((r) => ({
      timestamp: r.timestamp + shift,
      symbol: l.symbol,
      // Positive rate: longs pay shorts.
      amountUsd: (l.side === "long" ? -1 : 1) * l.size * l.markPrice * (r.ratePct / 100),
      ratePctHourly: r.ratePct,
      side: l.side,
      size: l.size,
    }));
  });
}

export const DEMO_PREFIX = "demo:";

export interface ReplayOptions {
  scenario?: Scenario;
  clock?: () => number;
}

export function createReplay(opts: ReplayOptions = {}): { source: DataSource; demo: DemoControl } {
  const scenario = opts.scenario ?? SOL_FLUSH;
  const clock = opts.clock ?? Date.now;
  const sessions = new Map<string, number>();

  // Unknown sessions (e.g. after a restart) show the finished state, so a
  // redeploy never replays alerts nobody asked for.
  const startOf = (authority: string) => sessions.get(authority) ?? clock() - scenario.durationMs;

  const source: DataSource = {
    kind: "replay",
    now: clock,
    async getAccount(authority) {
      const now = clock();
      const seconds = (now - startOf(authority)) / 1000;
      const base = buildBaseSnapshot(scenario, authority, now);
      return applyShocks(
        base,
        scenario.legs.map((l) => ({ symbol: l.symbol, pct: pathAt(l.path, seconds) })),
      );
    },
    async getFundingPayments(_authority, sinceMs) {
      return scenarioFunding(scenario, clock()).filter((p) => p.timestamp >= sinceMs);
    },
    async getCandles(symbol) {
      return scenario.legs.find((l) => l.symbol === symbol)?.candles ?? [];
    },
    async getLiquidations() {
      return [];
    },
    async getAssetClasses() {
      return assetClassesFromMarkets(markets);
    },
    async getPriceHistory(authority, symbol) {
      const leg = scenario.legs.find((l) => l.symbol === symbol);
      if (!leg) return [];
      const start = startOf(authority);
      const elapsed = Math.min(Math.max(0, (clock() - start) / 1000), scenario.durationMs / 1000);
      const points: PricePoint[] = [];
      for (let s = 0; s < elapsed; s += 5) points.push({ t: start + s * 1000, price: leg.markPrice * (1 + pathAt(leg.path, s)) });
      points.push({ t: start + elapsed * 1000, price: leg.markPrice * (1 + pathAt(leg.path, elapsed)) });
      return points;
    },
  };

  const demo: DemoControl = {
    start(chatId) {
      const authority = `${DEMO_PREFIX}${chatId}`;
      sessions.set(authority, clock());
      return authority;
    },
    isDemo: (authority) => authority.startsWith(DEMO_PREFIX),
  };

  return { source, demo };
}
