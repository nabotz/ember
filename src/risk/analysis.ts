// Deeper account analysis built on the same linear margin model as what-if:
// stress scenarios, what it takes to get safe, funding drift of the
// liquidation price, correlations between held markets, and class exposure.
import {
  RISK_TIERS,
  type AccountSnapshot,
  type AssetClass,
  type Candle,
  type ClassExposure,
  type CorrelationPair,
  type FundingDrift,
  type FundingPayment,
  type Position,
  type PriceShock,
  type SafetyPlan,
  type StressRow,
  type Subaccount,
} from "../core/types.js";
import { assessRisk, SIGMA_LADDER, PCT_LADDER } from "./engine.js";
import { applyShocks, estimateLiquidationPrice } from "./margin-model.js";

const HOUR = 3_600_000;
const LIQUIDATABLE = RISK_TIERS.indexOf("liquidatable");
/** Stress shocks are capped so a huge-vol market can't imply a price below zero. */
const MAX_SHOCK = 0.9;

export interface AnalysisInput {
  snapshot: AccountSnapshot;
  vols: Record<string, number | null | undefined>;
  funding: FundingPayment[];
  candles: Record<string, Candle[]>;
  classes: Record<string, AssetClass>;
  now: number;
}

const sideSign = (p: Position) => (p.side === "long" ? 1 : -1);
const allPositions = (s: AccountSnapshot) => s.subaccounts.flatMap((sub) => sub.positions.map((p) => ({ sub, p })));

function liquidatableIndexes(s: AccountSnapshot): Set<number> {
  return new Set(s.subaccounts.filter((x) => RISK_TIERS.indexOf(x.riskTier) >= LIQUIDATABLE).map((x) => x.index));
}

function runScenario(input: AnalysisInput, label: string, shocks: PriceShock[]): StressRow {
  const before = liquidatableIndexes(input.snapshot);
  const shocked = applyShocks(input.snapshot, shocks);
  const risk = assessRisk({ snapshot: shocked, vols: input.vols, funding: [], now: input.now });
  const liquidated = shocked.subaccounts
    .filter((s) => RISK_TIERS.indexOf(s.riskTier) >= LIQUIDATABLE && !before.has(s.index))
    .flatMap((s) => s.positions.map((p) => p.symbol));
  return { label, level: risk.level, riskTier: risk.riskTier, bufferUsd: risk.bufferUsd, liquidated };
}

/** Adverse k-sigma day for every position at once (perfectly correlated: a conservative bound), plus class-wide moves. */
export function stressTest(input: AnalysisInput): StressRow[] {
  const held = allPositions(input.snapshot);
  if (held.length === 0) return [];
  const rows: StressRow[] = [];
  const bySymbol = new Map(held.map(({ p }) => [p.symbol, p]));

  for (const k of [1, 2, 3]) {
    const shocks = [...bySymbol.values()].map((p) => {
      const vol = input.vols[p.symbol] ?? 0.05; // unknown vol: assume a 5% day
      return { symbol: p.symbol, pct: -sideSign(p) * Math.min(MAX_SHOCK, k * vol) };
    });
    rows.push(runScenario(input, `Every position ${k}σ against you`, shocks));
  }

  const classOf = (s: string) => input.classes[s] ?? "other";
  const moves: [AssetClass, string, number][] = [
    ["crypto", "Crypto", -0.1],
    ["crypto", "Crypto", -0.2],
    ["crypto", "Crypto", 0.1],
    ["equities", "Equities", -0.05],
    ["commodities", "Commodities", -0.05],
  ];
  for (const [cls, name, pct] of moves) {
    const symbols = [...bySymbol.keys()].filter((s) => classOf(s) === cls);
    if (symbols.length === 0) continue;
    // An up-move only matters for shorts.
    if (pct > 0 && !symbols.some((s) => bySymbol.get(s)!.side === "short")) continue;
    const sign = pct > 0 ? "+" : "−";
    rows.push(runScenario(input, `${name} ${sign}${Math.abs(pct * 100)}%`, symbols.map((symbol) => ({ symbol, pct }))));
  }
  return rows;
}

/** Distance (fraction of mark) of `p` from its liquidation price given subaccount EC/MM totals. */
function distanceAt(p: Position, ec: number, mm: number, qFactor: number): number | null {
  const s = sideSign(p);
  const denom = qFactor * (s * p.size - p.maintenanceMarginUsd / p.markPrice);
  if (denom === 0) return null;
  const liq = p.markPrice + (mm - ec) / denom;
  return (s * (p.markPrice - liq)) / p.markPrice;
}

/**
 * Deposit or reduction that brings the most at-risk position back to the
 * "watch" boundary (2.5σ, or 10% when vol is unknown). Uses the cross-margin
 * liquidation equation; reducing at mark realizes PnL into collateral, so EC
 * is unchanged while size and maintenance shrink. Fees are ignored.
 */
export function safetyPlan(input: AnalysisInput, mostAtRisk: { symbol: string; subaccountIndex: number } | undefined): SafetyPlan | null {
  if (!mostAtRisk) return null;
  const sub = input.snapshot.subaccounts.find((s) => s.index === mostAtRisk.subaccountIndex);
  const p = sub?.positions.find((x) => x.symbol === mostAtRisk.symbol);
  if (!sub || !p || p.markPrice <= 0 || p.size <= 0) return null;
  const current = distanceAt(p, sub.effectiveCollateralUsd, sub.maintenanceMarginUsd, 1);
  if (current === null) return null;

  const vol = input.vols[p.symbol] ?? null;
  const sigmaTarget = SIGMA_LADDER.find(([l]) => l === "warning")![1]; // watch starts here
  const pctTarget = PCT_LADDER.find(([l]) => l === "warning")![1];
  const target = vol ? sigmaTarget * vol : pctTarget;
  const base = {
    symbol: p.symbol,
    side: p.side,
    targetLevel: "watch" as const,
    targetDistancePct: target,
    targetSigma: vol ? sigmaTarget : null,
    currentDistancePct: current,
  };
  if (current >= target) return { ...base, addCollateralUsd: 0, reduceFraction: 0 };

  const s = sideSign(p);
  const liqTarget = p.markPrice * (1 - s * target);
  const ecNeeded = sub.maintenanceMarginUsd - (liqTarget - p.markPrice) * (s * p.size - p.maintenanceMarginUsd / p.markPrice);
  const addCollateralUsd = Math.max(0, ecNeeded - sub.effectiveCollateralUsd);

  // Closing fraction f scales this position's size and maintenance by (1 - f).
  const distAfterClose = (f: number) =>
    distanceAt(p, sub.effectiveCollateralUsd, sub.maintenanceMarginUsd - f * p.maintenanceMarginUsd, 1 - f) ?? -Infinity;
  let reduceFraction: number | null = null;
  if (distAfterClose(0.99) >= target) {
    let lo = 0;
    let hi = 0.99;
    for (let i = 0; i < 50; i++) {
      const mid = (lo + hi) / 2;
      if (distAfterClose(mid) >= target) hi = mid;
      else lo = mid;
    }
    reduceFraction = hi;
  }
  return { ...base, addCollateralUsd, reduceFraction };
}

/** Liquidation price now and after 7 days of the subaccount's current funding run-rate. */
export function fundingDrift(input: AnalysisInput, mostAtRisk: { symbol: string; subaccountIndex: number } | undefined): FundingDrift | null {
  if (!mostAtRisk) return null;
  const sub = input.snapshot.subaccounts.find((s) => s.index === mostAtRisk.subaccountIndex);
  const p = sub?.positions.find((x) => x.symbol === mostAtRisk.symbol);
  if (!sub || !p) return null;

  const latest = new Map<string, { at: number; rate: number }>();
  for (const f of input.funding) {
    if (input.now - f.timestamp > 3 * HOUR || f.timestamp > input.now) continue;
    const prev = latest.get(f.symbol);
    if (!prev || f.timestamp > prev.at) latest.set(f.symbol, { at: f.timestamp, rate: f.ratePctHourly });
  }
  let perDayUsd = 0;
  let known = false;
  for (const q of sub.positions) {
    const r = latest.get(q.symbol);
    if (!r) continue;
    known = true;
    perDayUsd += -sideSign(q) * q.notionalUsd * (r.rate / 100) * 24;
  }
  if (!known) return null;

  const liqNow = estimateLiquidationPrice(sub, p);
  const later: Subaccount = { ...sub, effectiveCollateralUsd: sub.effectiveCollateralUsd + 7 * perDayUsd };
  const liqIn7d = estimateLiquidationPrice(later, p);
  if (liqNow === null || liqIn7d === null) return null;
  return { symbol: p.symbol, perDayUsd, liqNow, liqIn7d };
}

function hourlyReturns(candles: Candle[]): Map<number, number> {
  const out = new Map<number, number>();
  const bars = [...candles].sort((a, b) => a.t - b.t);
  for (let i = 1; i < bars.length; i++) {
    const a = bars[i - 1]!;
    const b = bars[i]!;
    if (b.t - a.t === HOUR && a.c > 0 && b.c > 0) out.set(b.t, Math.log(b.c / a.c));
  }
  return out;
}

export function pearson(xs: number[], ys: number[]): number | null {
  const n = xs.length;
  if (n < 2) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i]! - mx;
    const dy = ys[i]! - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
}

/** Strongest pairwise correlations between held markets (≥ 48 shared hourly returns). */
export function correlations(input: AnalysisInput, minOverlap = 48): CorrelationPair[] {
  const sides = new Map<string, Position["side"]>();
  for (const { p } of allPositions(input.snapshot)) if (!sides.has(p.symbol)) sides.set(p.symbol, p.side);
  const symbols = [...sides.keys()].filter((s) => (input.candles[s]?.length ?? 0) > minOverlap);
  const returns = new Map(symbols.map((s) => [s, hourlyReturns(input.candles[s]!)]));
  const pairs: CorrelationPair[] = [];
  for (let i = 0; i < symbols.length; i++) {
    for (let j = i + 1; j < symbols.length; j++) {
      const a = symbols[i]!;
      const b = symbols[j]!;
      const ra = returns.get(a)!;
      const rb = returns.get(b)!;
      const xs: number[] = [];
      const ys: number[] = [];
      for (const [t, x] of ra) {
        const y = rb.get(t);
        if (y !== undefined) {
          xs.push(x);
          ys.push(y);
        }
      }
      if (xs.length < minOverlap) continue;
      const rho = pearson(xs, ys);
      if (rho === null) continue;
      const sameSide = sides.get(a) === sides.get(b);
      pairs.push({ a, b, rho, effect: (rho > 0) === sameSide ? "concentrates" : "hedges" });
    }
  }
  return pairs.sort((x, y) => Math.abs(y.rho) - Math.abs(x.rho)).slice(0, 3);
}

export function classExposure(input: AnalysisInput): ClassExposure[] {
  const by = new Map<AssetClass, ClassExposure>();
  for (const { p } of allPositions(input.snapshot)) {
    const cls = input.classes[p.symbol] ?? "other";
    const e = by.get(cls) ?? { assetClass: cls, longUsd: 0, shortUsd: 0 };
    if (p.side === "long") e.longUsd += p.notionalUsd;
    else e.shortUsd += p.notionalUsd;
    by.set(cls, e);
  }
  return [...by.values()].sort((a, b) => b.longUsd + b.shortUsd - (a.longUsd + a.shortUsd));
}
