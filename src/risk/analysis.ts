// Deeper account analysis built on the same linear margin model as what-if:
// stress scenarios, what it takes to get safe, funding drift of the
// liquidation price, correlations between held markets, and class exposure.
import {
  ALERT_LEVELS,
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
import { applyShocks, estimateLiquidationPrice, tierFor } from "./margin-model.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LIQUIDATABLE = RISK_TIERS.indexOf("liquidatable");
const WATCH = ALERT_LEVELS.indexOf("watch");
/** Stress shocks are capped so a huge-vol market can't imply a price at or below zero. */
const MAX_SHOCK = 0.9;
/** Unknown volatility is treated as a 5% day. */
const FALLBACK_VOL = 0.05;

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
const usable = (p: Position) => Number.isFinite(p.markPrice) && p.markPrice > 0 && Number.isFinite(p.size) && p.size > 0;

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

const worse = (a: StressRow, b: StressRow) => (b.bufferUsd < a.bufferUsd ? b : a);

/**
 * Adverse k-sigma day for every position at once (a conservative, perfectly
 * correlated bound), plus class-wide moves. A symbol held both long and short
 * (in different subaccounts) can't move against both, so both directions are
 * tried and the worse outcome is reported.
 */
export function stressTest(input: AnalysisInput): StressRow[] {
  const held = allPositions(input.snapshot).filter(({ p }) => usable(p));
  if (held.length === 0) return [];
  const sides = new Map<string, Set<Position["side"]>>();
  for (const { p } of held) sides.set(p.symbol, (sides.get(p.symbol) ?? new Set()).add(p.side));
  const mixed = [...sides].filter(([, s]) => s.size > 1).map(([sym]) => sym);
  const unknownVol = [...sides.keys()].some((s) => !input.vols[s]);

  const rows: StressRow[] = [];
  for (const k of [1, 2, 3]) {
    const shocksFor = (mixedDir: 1 | -1) =>
      [...sides].map(([symbol, s]) => {
        const vol = input.vols[symbol] || FALLBACK_VOL;
        const dir = s.size > 1 ? mixedDir : s.has("long") ? -1 : 1;
        return { symbol, pct: dir * Math.min(MAX_SHOCK, k * vol) };
      });
    const label = `Every position ${k}σ against you${unknownVol ? " (5%/day where vol unknown)" : ""}`;
    let row = runScenario(input, label, shocksFor(-1));
    if (mixed.length) row = worse(row, runScenario(input, label, shocksFor(1)));
    rows.push(row);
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
    const symbols = [...sides.keys()].filter((s) => classOf(s) === cls);
    if (symbols.length === 0) continue;
    // An up-move only matters if some position in the class is short.
    if (pct > 0 && !symbols.some((s) => sides.get(s)!.has("short"))) continue;
    const sign = pct > 0 ? "+" : "−";
    rows.push(runScenario(input, `${name} ${sign}${Math.abs(pct * 100)}%`, symbols.map((symbol) => ({ symbol, pct }))));
  }
  return rows;
}

/** Re-derive tier and liquidation prices for a hypothetically changed subaccount. */
function reprice(sub: Subaccount): Subaccount {
  const next = { ...sub };
  next.riskTier = tierFor(next);
  next.positions = next.positions.map((p) => ({ ...p, liquidationPrice: estimateLiquidationPrice(next, p) }));
  return next;
}

function levelOf(input: AnalysisInput, snapshot: AccountSnapshot, sub: number, symbol: string): number {
  const risk = assessRisk({ snapshot, vols: input.vols, funding: [], now: input.now });
  const p = risk.positions.find((x) => x.subaccountIndex === sub && x.symbol === symbol);
  return p ? ALERT_LEVELS.indexOf(p.level) : Infinity;
}

function withSub(snapshot: AccountSnapshot, sub: Subaccount): AccountSnapshot {
  return { ...snapshot, subaccounts: snapshot.subaccounts.map((s) => (s.index === sub.index ? sub : s)) };
}

function deposit(sub: Subaccount, usd: number): Subaccount {
  return reprice({
    ...sub,
    collateralUsd: sub.collateralUsd + usd,
    effectiveCollateralUsd: sub.effectiveCollateralUsd + usd,
    portfolioValueUsd: sub.portfolioValueUsd + usd,
  });
}

/** Close fraction f of one position at mark: PnL is realized into collateral (EC unchanged); size and margins shrink. */
function reduce(sub: Subaccount, symbol: string, f: number): Subaccount {
  const p = sub.positions.find((x) => x.symbol === symbol)!;
  const k = 1 - f;
  const cancelRatio = sub.initialMarginUsd > 0 ? sub.cancelMarginUsd / sub.initialMarginUsd : 0.75;
  const initialMarginUsd = sub.initialMarginUsd - f * p.initialMarginUsd;
  return reprice({
    ...sub,
    initialMarginUsd,
    cancelMarginUsd: initialMarginUsd * cancelRatio,
    maintenanceMarginUsd: sub.maintenanceMarginUsd - f * p.maintenanceMarginUsd,
    unrealizedPnlUsd: sub.unrealizedPnlUsd - f * p.unrealizedPnlUsd,
    positions: sub.positions.map((x) =>
      x.symbol === symbol
        ? {
            ...x,
            size: x.size * k,
            notionalUsd: x.notionalUsd * k,
            unrealizedPnlUsd: x.unrealizedPnlUsd * k,
            initialMarginUsd: x.initialMarginUsd * k,
            maintenanceMarginUsd: x.maintenanceMarginUsd * k,
          }
        : x,
    ),
  });
}

/** Smallest x in [0, hi] with ok(x), assuming ok is monotonic; null when ok(hi) is false. */
function search(ok: (x: number) => boolean, hi: number, iterations = 60): number | null {
  if (ok(0)) return 0;
  if (!ok(hi)) return null;
  let lo = 0;
  for (let i = 0; i < iterations; i++) {
    const mid = (lo + hi) / 2;
    if (ok(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

/**
 * Deposit, or fraction to close, that brings the most at-risk position back
 * to WATCH or safer as the engine itself grades it: sigma/percent ladder,
 * the 1.5% hard floor and Phoenix's tier (initial margin) all count. The
 * deposit must reach that position's own subaccount: an isolated account is
 * not helped by cross collateral. Resting orders and fees are ignored.
 */
export function safetyPlan(input: AnalysisInput, mostAtRisk: { symbol: string; subaccountIndex: number } | undefined): SafetyPlan | null {
  if (!mostAtRisk) return null;
  const sub = input.snapshot.subaccounts.find((s) => s.index === mostAtRisk.subaccountIndex);
  const p = sub?.positions.find((x) => x.symbol === mostAtRisk.symbol);
  // No Phoenix liquidation price means nothing to move away from.
  if (!sub || !p || !usable(p) || p.liquidationPrice === null) return null;

  const vol = input.vols[p.symbol] || null;
  const sigmaTarget = SIGMA_LADDER.find(([l]) => l === "warning")![1];
  const pctTarget = PCT_LADDER.find(([l]) => l === "warning")![1];
  const current = (sideSign(p) * (p.markPrice - p.liquidationPrice)) / p.markPrice;
  const base = {
    symbol: p.symbol,
    side: p.side,
    subaccountIndex: sub.index,
    targetLevel: "watch" as const,
    targetDistancePct: vol ? sigmaTarget * vol : pctTarget,
    targetSigma: vol ? sigmaTarget : null,
    currentDistancePct: current,
  };
  const safe = (snap: AccountSnapshot) => levelOf(input, snap, sub.index, p.symbol) <= WATCH;
  if (safe(input.snapshot)) return { ...base, addCollateralUsd: 0, reduceFraction: 0 };

  // Upper bound: enough collateral to cover the whole notional twice over.
  const addHi = 2 * p.notionalUsd + sub.initialMarginUsd + Math.abs(sub.effectiveCollateralUsd);
  const add = search((x) => safe(withSub(input.snapshot, deposit(sub, x))), addHi);
  const cut = search((f) => safe(withSub(input.snapshot, reduce(sub, p.symbol, f))), 0.9999);
  if (add === null) return null;
  return { ...base, addCollateralUsd: add, reduceFraction: cut };
}

/**
 * Liquidation price now (Phoenix's) and after 7 days at the subaccount's
 * current funding run-rate. Only projected when every open leg in that
 * subaccount has a fresh, finite rate; mark stands in for index.
 */
export function fundingDrift(input: AnalysisInput, mostAtRisk: { symbol: string; subaccountIndex: number } | undefined): FundingDrift | null {
  if (!mostAtRisk) return null;
  const sub = input.snapshot.subaccounts.find((s) => s.index === mostAtRisk.subaccountIndex);
  const p = sub?.positions.find((x) => x.symbol === mostAtRisk.symbol);
  if (!sub || !p || p.liquidationPrice === null) return null;

  const latest = new Map<string, { at: number; rate: number }>();
  for (const f of input.funding) {
    if (input.now - f.timestamp > 3 * HOUR || f.timestamp > input.now || !Number.isFinite(f.ratePctHourly)) continue;
    const prev = latest.get(f.symbol);
    if (!prev || f.timestamp > prev.at) latest.set(f.symbol, { at: f.timestamp, rate: f.ratePctHourly });
  }
  let perDayUsd = 0;
  for (const q of sub.positions) {
    const r = latest.get(q.symbol);
    if (!r) return null; // incomplete coverage: a partial projection would mislead
    perDayUsd += -sideSign(q) * q.notionalUsd * (r.rate / 100) * 24;
  }
  if (!Number.isFinite(perDayUsd)) return null;

  // Anchor to Phoenix's own trigger; the model supplies only the 7-day shift.
  const modelNow = estimateLiquidationPrice(sub, p);
  const modelLater = estimateLiquidationPrice({ ...sub, effectiveCollateralUsd: sub.effectiveCollateralUsd + 7 * perDayUsd }, p);
  if (modelNow === null || modelLater === null) return null;
  const liqIn7d = p.liquidationPrice + (modelLater - modelNow);
  if (!Number.isFinite(liqIn7d) || liqIn7d <= 0) return null;
  return { symbol: p.symbol, perDayUsd, liqNow: p.liquidationPrice, liqIn7d };
}

function hourlyReturns(candles: Candle[], since: number): Map<number, number> {
  const out = new Map<number, number>();
  const bars = [...candles].sort((a, b) => a.t - b.t);
  for (let i = 1; i < bars.length; i++) {
    const a = bars[i - 1]!;
    const b = bars[i]!;
    if (b.t < since) continue;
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

/**
 * Strongest pairwise correlations over the trailing 7 days (≥ 48 shared
 * hourly returns), classified by each market's NET signed exposure across
 * subaccounts. Markets netting to ~zero are left out.
 */
export function correlations(input: AnalysisInput, minOverlap = 48): CorrelationPair[] {
  const net = new Map<string, number>();
  for (const { p } of allPositions(input.snapshot)) {
    if (usable(p)) net.set(p.symbol, (net.get(p.symbol) ?? 0) + sideSign(p) * p.notionalUsd);
  }
  const gross = [...net.values()].reduce((a, v) => a + Math.abs(v), 0);
  const since = input.now - 7 * DAY;
  const symbols = [...net.keys()].filter((s) => Math.abs(net.get(s)!) > gross * 1e-3 && (input.candles[s]?.length ?? 0) > minOverlap);
  const returns = new Map(symbols.map((s) => [s, hourlyReturns(input.candles[s]!, since)]));
  const pairs: CorrelationPair[] = [];
  for (let i = 0; i < symbols.length; i++) {
    for (let j = i + 1; j < symbols.length; j++) {
      const a = symbols[i]!;
      const b = symbols[j]!;
      const rb = returns.get(b)!;
      const xs: number[] = [];
      const ys: number[] = [];
      for (const [t, x] of returns.get(a)!) {
        const y = rb.get(t);
        if (y !== undefined) {
          xs.push(x);
          ys.push(y);
        }
      }
      if (xs.length < minOverlap) continue;
      const rho = pearson(xs, ys);
      if (rho === null || !Number.isFinite(rho)) continue;
      const sameSide = Math.sign(net.get(a)!) === Math.sign(net.get(b)!);
      pairs.push({ a, b, rho, effect: (rho > 0) === sameSide ? "concentrates" : "hedges" });
    }
  }
  return pairs.sort((x, y) => Math.abs(y.rho) - Math.abs(x.rho)).slice(0, 3);
}

export function classExposure(input: AnalysisInput): ClassExposure[] {
  const by = new Map<AssetClass, ClassExposure>();
  for (const { p } of allPositions(input.snapshot)) {
    if (!usable(p)) continue;
    const cls = input.classes[p.symbol] ?? "other";
    const e = by.get(cls) ?? { assetClass: cls, longUsd: 0, shortUsd: 0 };
    if (p.side === "long") e.longUsd += p.notionalUsd;
    else e.shortUsd += p.notionalUsd;
    by.set(cls, e);
  }
  return [...by.values()].sort((a, b) => b.longUsd + b.shortUsd - (a.longUsd + a.shortUsd));
}
