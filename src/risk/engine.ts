import {
  ALERT_LEVELS,
  RISK_TIERS,
  type AccountRisk,
  type AccountSnapshot,
  type AlertLevel,
  type FundingPayment,
  type PositionRisk,
  type RiskTier,
} from "../core/types.js";
import { summarizeFunding, type FundingExposure } from "./funding.js";

/**
 * Distance-to-liquidation ladders. Sigma (24h realized vol) is preferred
 * because 5% means very different things on EURUSD and on a memecoin; plain
 * percent is the fallback when vol is unknown.
 */
export const SIGMA_LADDER: [AlertLevel, number][] = [
  ["critical", 0.75],
  ["danger", 1.5],
  ["warning", 2.5],
  ["watch", 4],
];
export const PCT_LADDER: [AlertLevel, number][] = [
  ["critical", 0.02],
  ["danger", 0.05],
  ["warning", 0.1],
  ["watch", 0.2],
];
/** Closer than this is critical regardless of volatility. */
const HARD_CRITICAL_PCT = 0.015;

const TIER_LEVEL: Record<RiskTier, AlertLevel> = {
  safe: "ok",
  atRisk: "warning",
  cancellable: "danger",
  liquidatable: "critical",
  backstopLiquidatable: "critical",
  highRisk: "critical",
};

export const levelRank = (l: AlertLevel) => ALERT_LEVELS.indexOf(l);
export const worseLevel = (a: AlertLevel, b: AlertLevel) => (levelRank(a) >= levelRank(b) ? a : b);
const worseTier = (a: RiskTier, b: RiskTier) => (RISK_TIERS.indexOf(a) >= RISK_TIERS.indexOf(b) ? a : b);

function ladder(value: number, steps: [AlertLevel, number][]): AlertLevel {
  for (const [level, limit] of steps) if (value < limit) return level;
  return "ok";
}

export function distanceLevel(distancePct: number | null, distanceSigma: number | null): AlertLevel {
  if (distancePct === null) return "ok";
  if (distancePct < HARD_CRITICAL_PCT) return "critical";
  return distanceSigma !== null ? ladder(distanceSigma, SIGMA_LADDER) : ladder(distancePct, PCT_LADDER);
}

export interface RiskInput {
  snapshot: AccountSnapshot;
  /** 24h realized vol per symbol (fraction); missing/null = unknown. */
  vols: Record<string, number | null | undefined>;
  funding: FundingPayment[];
  now: number;
}

export function assessRisk({ snapshot, vols, funding, now }: RiskInput): AccountRisk {
  const positions: PositionRisk[] = [];
  let riskTier: RiskTier = "safe";
  let equityUsd = 0;
  let maintenanceMarginUsd = 0;
  let bufferUsd = 0;
  const exposures: FundingExposure[] = [];

  for (const sub of snapshot.subaccounts) {
    riskTier = worseTier(riskTier, sub.riskTier);
    equityUsd += sub.portfolioValueUsd;
    maintenanceMarginUsd += sub.maintenanceMarginUsd;
    const subBuffer = sub.effectiveCollateralUsd - sub.maintenanceMarginUsd;
    if (sub.positions.length > 0) {
      bufferUsd += subBuffer;
      exposures.push({ bufferUsd: subBuffer, positions: sub.positions });
    }

    for (const p of sub.positions) {
      const liq = p.liquidationPrice;
      let distancePct: number | null = null;
      if (liq !== null && p.markPrice > 0) {
        // Signed: negative means mark is already past the liquidation price.
        distancePct = p.side === "long" ? (p.markPrice - liq) / p.markPrice : (liq - p.markPrice) / p.markPrice;
      }
      const vol24h = vols[p.symbol] ?? null;
      const distanceSigma = distancePct !== null && vol24h ? distancePct / vol24h : null;
      positions.push({
        subaccountIndex: sub.index,
        symbol: p.symbol,
        side: p.side,
        size: p.size,
        entryPrice: p.entryPrice,
        markPrice: p.markPrice,
        notionalUsd: p.notionalUsd,
        unrealizedPnlUsd: p.unrealizedPnlUsd,
        liquidationPrice: liq,
        distancePct,
        distanceSigma,
        vol24h,
        level: worseLevel(distanceLevel(distancePct, distanceSigma), TIER_LEVEL[sub.riskTier]),
        hasStopLoss: p.hasStopLoss,
      });
    }
  }

  // Severity first, then raw distance: one unit across all positions.
  positions.sort(
    (a, b) => levelRank(b.level) - levelRank(a.level) || (a.distancePct ?? Infinity) - (b.distancePct ?? Infinity),
  );

  const level = positions.reduce<AlertLevel>((acc, p) => worseLevel(acc, p.level), TIER_LEVEL[riskTier]);

  return {
    authority: snapshot.authority,
    at: snapshot.takenAt,
    riskTier,
    level,
    equityUsd,
    maintenanceMarginUsd,
    bufferUsd,
    positions,
    funding: summarizeFunding(funding, now, exposures),
  };
}
