// Linear margin model used for what-if shocks and replay scenarios.
//
// Within a leverage tier Phoenix margins are linear in notional:
//   initial margin     = notional / maxLeverage
//   maintenance margin = initial * 50%, cancel = initial * 75%,
//   backstop = initial * 20%, high-risk = initial * 10%
// and unrealized PnL feeds effective collateral 1:1. Holding every other
// position fixed, the cross-margin liquidation price of position j solves
//   EC + s_j*q_j*(P - m_j) = MM - MM_j + MM_j*P/m_j
// which reproduces Phoenix's own liquidationPrice (see margin-model.test.ts).
//
// Scope: perp mark moves only. Spot collateral (SOL, cbBTC) is held at its
// current value, resting orders are ignored, and the cancel-margin factor is
// the subaccount's blended one. Good for "what if SOL drops 10%" on a USDC
// account; an approximation otherwise.
import type { AccountSnapshot, Position, PriceShock, RiskTier, Subaccount } from "../core/types.js";

const BACKSTOP_OF_INITIAL = 0.2;
const HIGH_RISK_OF_INITIAL = 0.1;

const sign = (p: Position) => (p.side === "long" ? 1 : -1);

/** Phoenix risk tier from margin levels (docs: Risk Tiers And Liquidation). */
export function tierFor(sub: Pick<Subaccount, "effectiveCollateralUsd" | "initialMarginUsd" | "cancelMarginUsd" | "maintenanceMarginUsd" | "positions">): RiskTier {
  const ec = sub.effectiveCollateralUsd;
  const im = sub.initialMarginUsd;
  if (sub.positions.length === 0) return "safe";
  // Underwater with open risk is the worst tier, even if margins collapsed to 0.
  if (ec <= 0) return "highRisk";
  if (im <= 0) return "safe";
  if (ec < im * HIGH_RISK_OF_INITIAL) return "highRisk";
  if (ec < im * BACKSTOP_OF_INITIAL) return "backstopLiquidatable";
  if (ec < sub.maintenanceMarginUsd) return "liquidatable";
  if (ec <= sub.cancelMarginUsd) return "cancellable";
  if (ec < im) return "atRisk";
  return "safe";
}

/** Liquidation price of one position in a subaccount, others held fixed. */
export function estimateLiquidationPrice(sub: Subaccount, pos: Position): number | null {
  if (pos.markPrice <= 0 || pos.size <= 0) return null;
  const mmPerPrice = pos.maintenanceMarginUsd / pos.markPrice;
  const denom = sign(pos) * pos.size - mmPerPrice;
  if (denom === 0) return null;
  const p = pos.markPrice + (sub.maintenanceMarginUsd - sub.effectiveCollateralUsd) / denom;
  return p > 0 ? p : null;
}

function shockPosition(pos: Position, newMark: number): { pos: Position; dPnl: number } {
  const ratio = newMark / pos.markPrice;
  const dPnl = sign(pos) * pos.size * (newMark - pos.markPrice);
  return {
    dPnl,
    pos: {
      ...pos,
      markPrice: newMark,
      notionalUsd: pos.notionalUsd * ratio,
      unrealizedPnlUsd: pos.unrealizedPnlUsd + dPnl,
      initialMarginUsd: pos.initialMarginUsd * ratio,
      maintenanceMarginUsd: pos.maintenanceMarginUsd * ratio,
    },
  };
}

/**
 * Applies price shocks and recomputes margins, tiers and liquidation prices.
 * Unshocked subaccounts are returned unchanged (Phoenix values kept).
 */
export function applyShocks(snapshot: AccountSnapshot, shocks: PriceShock[]): AccountSnapshot {
  for (const s of shocks) {
    if (!Number.isFinite(s.pct) || s.pct <= -1) throw new RangeError(`price shock for ${s.symbol} must be above -100%`);
  }
  const bySymbol = new Map(shocks.map((s) => [s.symbol.toUpperCase(), s.pct]));
  const subaccounts = snapshot.subaccounts.map((sub) => {
    if (!sub.positions.some((p) => bySymbol.has(p.symbol.toUpperCase()))) return sub;
    let dEc = 0;
    let dIm = 0;
    let dMm = 0;
    const positions = sub.positions.map((p) => {
      const pct = bySymbol.get(p.symbol.toUpperCase());
      if (pct === undefined) return p;
      const { pos, dPnl } = shockPosition(p, p.markPrice * (1 + pct));
      dEc += dPnl;
      dIm += pos.initialMarginUsd - p.initialMarginUsd;
      dMm += pos.maintenanceMarginUsd - p.maintenanceMarginUsd;
      return pos;
    });
    const cancelRatio = sub.initialMarginUsd > 0 ? sub.cancelMarginUsd / sub.initialMarginUsd : 0.75;
    const initialMarginUsd = sub.initialMarginUsd + dIm;
    const next: Subaccount = {
      ...sub,
      positions,
      effectiveCollateralUsd: sub.effectiveCollateralUsd + dEc,
      portfolioValueUsd: sub.portfolioValueUsd + dEc,
      unrealizedPnlUsd: sub.unrealizedPnlUsd + dEc,
      initialMarginUsd,
      cancelMarginUsd: initialMarginUsd * cancelRatio,
      maintenanceMarginUsd: sub.maintenanceMarginUsd + dMm,
    };
    next.riskTier = tierFor(next);
    next.riskState = next.effectiveCollateralUsd <= 0 ? "underwater" : next.riskTier === "safe" ? "healthy" : "unhealthy";
    next.positions = positions.map((p) => ({ ...p, liquidationPrice: estimateLiquidationPrice(next, p) }));
    return next;
  });
  return { ...snapshot, subaccounts };
}
