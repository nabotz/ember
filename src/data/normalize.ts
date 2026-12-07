// Raw Phoenix API JSON -> domain types. The only place that knows API shapes.
import type {
  AccountSnapshot,
  AssetClass,
  Candle,
  FundingPayment,
  LiquidationEvent,
  Position,
  RiskState,
  RiskTier,
  Subaccount,
} from "../core/types.js";

type Amount = { ui: string } | string | number | null | undefined;

/** Phoenix amounts are `{ value, decimals, ui }`, decimal strings, or numbers. */
export function num(x: Amount): number {
  if (x == null) return 0;
  if (typeof x === "number") return x;
  const n = Number(typeof x === "string" ? x : x.ui);
  return Number.isFinite(n) ? n : 0;
}

export interface RawPositionMargin {
  positionValue: Amount;
  initialMargin: Amount;
  maintenanceMargin: Amount;
  liquidationPrice?: Amount;
}

export interface RawSubaccount {
  subaccountIndex: number;
  collateral: string;
  margin?: {
    effectiveCollateral: Amount;
    portfolioValue: Amount;
    unrealizedPnl: Amount;
    unsettledFundingOwed: Amount;
    maintenanceMargin: Amount;
    cancelMargin: Amount;
    initialMargin: Amount;
    riskState: RiskState;
    riskTier: RiskTier;
    positions: Record<string, RawPositionMargin>;
  };
  marginError?: string;
  positions?: {
    symbol: string;
    basePositionLots: string;
    entryPriceUsd: string;
    virtualQuotePositionLots: string;
    stopLossTriggers?: unknown[];
    conditionalStopLossTriggers?: unknown[];
  }[];
}

export interface RawTraderState {
  authority: string;
  slot: number;
  snapshot: { subaccounts: RawSubaccount[] };
}

/** Asset class per market from /v1/view/exchange/markets metadata (FX pairs have none). */
export function assetClassesFromMarkets(markets: { symbol: string; metadata?: { assetClass?: string | null } | null }[]): Record<string, AssetClass> {
  const known: AssetClass[] = ["crypto", "equities", "commodities", "fx"];
  return Object.fromEntries(
    markets.map((m) => {
      const c = (m.metadata?.assetClass ?? undefined) as AssetClass | undefined;
      const cls: AssetClass = c && known.includes(c) ? c : /^[A-Z]{3}USD$|^USD[A-Z]{3}$/.test(m.symbol) ? "fx" : "other";
      return [m.symbol, cls];
    }),
  );
}

/** baseLotsDecimals per market symbol, from /v1/view/exchange/markets. */
export type LotDecimals = Record<string, number>;

export function lotDecimalsFromMarkets(markets: { symbol: string; baseLotsDecimals: number }[]): LotDecimals {
  return Object.fromEntries(markets.map((m) => [m.symbol, m.baseLotsDecimals]));
}

/** Phoenix couldn't compute margin for a subaccount with open positions. */
export class MarginUnavailableError extends Error {
  constructor(authority: string, subaccount: number, code?: string) {
    super(`margin unavailable for ${authority} subaccount ${subaccount}${code ? ` (${code})` : ""}`);
  }
}

const QUOTE_LOT_USD = 1e-6; // quote lots are USDC atoms

export function normalizeTraderState(
  raw: RawTraderState,
  lotDecimals: LotDecimals,
  takenAt: number,
): AccountSnapshot {
  const subaccounts: Subaccount[] = [];
  for (const s of raw.snapshot.subaccounts) {
    const m = s.margin;
    const open = (s.positions ?? []).filter((p) => Number(p.basePositionLots) !== 0);
    // Never fabricate a calm reading: without margin we can't price risk.
    if (open.length > 0 && !m) throw new MarginUnavailableError(raw.authority, s.subaccountIndex, s.marginError);
    const positions: Position[] = [];
    for (const p of open) {
      const lots = Number(p.basePositionLots);
      const decimals = lotDecimals[p.symbol];
      if (decimals === undefined) throw new Error(`unknown market ${p.symbol}`);
      const size = Math.abs(lots) / 10 ** decimals;
      const pm = m?.positions[p.symbol];
      if (m && !pm) throw new MarginUnavailableError(raw.authority, s.subaccountIndex, `no margin row for ${p.symbol}`);
      const signedValue = num(pm?.positionValue);
      const notionalUsd = Math.abs(signedValue);
      const markPrice = size > 0 ? notionalUsd / size : 0;
      const entryPrice = num(p.entryPriceUsd);
      const side = lots > 0 ? "long" : "short";
      const liq = num(pm?.liquidationPrice);
      positions.push({
        symbol: p.symbol,
        side,
        size,
        entryPrice,
        markPrice,
        notionalUsd,
        // Exact quote basis, not the rounded display entry.
        unrealizedPnlUsd: signedValue + Number(p.virtualQuotePositionLots) * QUOTE_LOT_USD,
        initialMarginUsd: num(pm?.initialMargin),
        maintenanceMarginUsd: num(pm?.maintenanceMargin),
        liquidationPrice: liq > 0 ? liq : null,
        hasStopLoss: (p.stopLossTriggers?.length ?? 0) + (p.conditionalStopLossTriggers?.length ?? 0) > 0,
      });
    }
    const collateralUsd = num(s.collateral) * QUOTE_LOT_USD;
    const portfolioValueUsd = m ? num(m.portfolioValue) : collateralUsd;
    if (positions.length === 0 && collateralUsd === 0 && portfolioValueUsd === 0) continue;
    subaccounts.push({
      index: s.subaccountIndex,
      collateralUsd,
      portfolioValueUsd,
      effectiveCollateralUsd: m ? num(m.effectiveCollateral) : collateralUsd,
      initialMarginUsd: num(m?.initialMargin),
      cancelMarginUsd: num(m?.cancelMargin),
      maintenanceMarginUsd: num(m?.maintenanceMargin),
      unrealizedPnlUsd: num(m?.unrealizedPnl),
      unsettledFundingUsd: num(m?.unsettledFundingOwed),
      riskState: m?.riskState ?? "healthy",
      riskTier: m?.riskTier ?? "safe",
      positions,
    });
  }
  return { authority: raw.authority, slot: raw.slot, takenAt, subaccounts };
}

export interface RawFundingEvent {
  timestamp: number;
  symbol: string;
  fundingPayment: string;
  fundingRatePercentage: string;
  positionSize: string;
  positionSide: string;
}

export function normalizeFunding(events: RawFundingEvent[]): FundingPayment[] {
  return events.map((e) => ({
    timestamp: e.timestamp * 1000,
    symbol: e.symbol,
    amountUsd: Number(e.fundingPayment),
    ratePctHourly: Number(e.fundingRatePercentage),
    side: e.positionSide.toLowerCase() === "long" ? "long" : "short",
    size: Math.abs(Number(e.positionSize)),
  }));
}

export interface RawCandle {
  time: number;
  markOpen: number;
  markHigh: number;
  markLow: number;
  markClose: number;
  isFinal?: boolean;
}

/** Uses mark-price OHLC, since mark drives liquidation. Drops the still-forming bar. */
export function normalizeCandles(bars: RawCandle[]): Candle[] {
  return bars
    .filter((b) => b.isFinal !== false)
    .map((b) => ({ t: b.time, o: b.markOpen, h: b.markHigh, l: b.markLow, c: b.markClose }))
    .sort((a, b) => a.t - b.t);
}

export interface RawLiquidation {
  timestamp: number;
  symbol: string;
  kind: string;
  role: string;
  signature: string;
}

export function normalizeLiquidations(data: RawLiquidation[]): LiquidationEvent[] {
  return data.map((l) => ({
    timestamp: l.timestamp * 1000,
    symbol: l.symbol,
    kind: l.kind,
    role: l.role,
    signature: l.signature,
  }));
}
