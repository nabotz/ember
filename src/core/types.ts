// Domain types shared by every layer. Raw Phoenix API shapes never leave
// src/data/; everything else works with these plain-number types.
// Changing this file changes the contract between agents: coordinate first.

/** Phoenix risk tiers, healthiest first. Index order is meaningful. */
export const RISK_TIERS = [
  "safe", // effective collateral >= initial margin
  "atRisk", // cancel margin < EC < initial margin
  "cancellable", // maintenance < EC <= cancel margin; risk-increasing orders can be cancelled
  "liquidatable", // EC < maintenance margin; market liquidation
  "backstopLiquidatable", // EC < backstop threshold
  "highRisk", // EC < high-risk threshold; ADL eligible
] as const;
export type RiskTier = (typeof RISK_TIERS)[number];

export type RiskState = "healthy" | "unhealthy" | "underwater" | "zeroCollateralNoPositions";

export type Side = "long" | "short";

/** One open perp position. USD amounts and prices are plain numbers. */
export interface Position {
  symbol: string;
  side: Side;
  /** Base units, always > 0. */
  size: number;
  entryPrice: number;
  markPrice: number;
  /** size * markPrice, always >= 0. */
  notionalUsd: number;
  unrealizedPnlUsd: number;
  initialMarginUsd: number;
  maintenanceMarginUsd: number;
  /** Phoenix's own estimate; null when the API gives none. */
  liquidationPrice: number | null;
  /** A stop-loss trigger is attached. Undefined when unknown (e.g. demo legs built without it). */
  hasStopLoss?: boolean;
}

/** Subaccount 0 is cross margin; indexes > 0 are isolated. */
export interface Subaccount {
  index: number;
  collateralUsd: number;
  /** Mark-to-market value incl. spot collateral at full value (what the account is worth). */
  portfolioValueUsd: number;
  /** Margin value: spot collateral at its haircut, uPnL credit applied (what risk is measured on). */
  effectiveCollateralUsd: number;
  initialMarginUsd: number;
  cancelMarginUsd: number;
  maintenanceMarginUsd: number;
  unrealizedPnlUsd: number;
  unsettledFundingUsd: number;
  riskState: RiskState;
  riskTier: RiskTier;
  positions: Position[];
}

export interface AccountSnapshot {
  authority: string;
  slot: number;
  /** Unix ms when the snapshot was taken (replay: the replay clock). */
  takenAt: number;
  /** Only subaccounts with collateral or positions. */
  subaccounts: Subaccount[];
}

export interface FundingPayment {
  /** Unix ms. */
  timestamp: number;
  symbol: string;
  /** > 0 received, < 0 paid. */
  amountUsd: number;
  /** Hourly funding rate in percent (0.0013 = 0.0013% per hour). Positive: longs pay shorts. */
  ratePctHourly: number;
  side: Side;
  size: number;
}

export interface Candle {
  /** Bar open time, unix ms. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

/** One point of a price chart. */
export interface PricePoint {
  /** Unix ms. */
  t: number;
  price: number;
}

export interface LiquidationEvent {
  timestamp: number;
  symbol: string;
  /** "market_order" | "adl" | "backstop" */
  kind: string;
  /** e.g. "liquidatee", "backstop_liquidatee", "adl_closed_long" */
  role: string;
  signature: string;
}

// ---------------------------------------------------------------------------
// Risk engine output (consumed by alerts, bot, Q&A, MCP)
// ---------------------------------------------------------------------------

/** Our own alert ladder, worst last. Combines Phoenix tier with distance metrics. */
export const ALERT_LEVELS = ["ok", "watch", "warning", "danger", "critical"] as const;
export type AlertLevel = (typeof ALERT_LEVELS)[number];

export interface PositionRisk {
  subaccountIndex: number;
  symbol: string;
  side: Side;
  size: number;
  entryPrice: number;
  markPrice: number;
  notionalUsd: number;
  unrealizedPnlUsd: number;
  liquidationPrice: number | null;
  /** Adverse move to liquidation as a fraction of mark (0.08 = 8%). Negative = already past it. null without a liq price. */
  distancePct: number | null;
  /** Same distance in units of 24h realized volatility (sigma). null when vol is unknown. */
  distanceSigma: number | null;
  /** Realized 24h volatility used for distanceSigma, as a fraction (0.04 = 4%). */
  vol24h: number | null;
  level: AlertLevel;
  /** Copied from Position; undefined when unknown. */
  hasStopLoss?: boolean;
}

export interface FundingSummary {
  /** Net funding, > 0 received, < 0 paid. */
  last24hUsd: number;
  last7dUsd: number;
  byMarket: { symbol: string; last24hUsd: number; last7dUsd: number }[];
  /** Current positions at each market's latest hourly rate, over 24h. */
  projectedDailyUsd: number;
  /** Days until projected funding alone eats the first subaccount's margin buffer. null when no subaccount pays net funding. */
  daysToEatBuffer: number | null;
}

export interface AccountRisk {
  authority: string;
  /** Unix ms of the underlying snapshot. */
  at: number;
  /** Worst Phoenix tier across subaccounts. */
  riskTier: RiskTier;
  /** Worst alert level across positions and tier. */
  level: AlertLevel;
  /** Sum of subaccount portfolio values. */
  equityUsd: number;
  maintenanceMarginUsd: number;
  /** effective collateral - maintenance margin, summed over subaccounts. */
  bufferUsd: number;
  /** Sorted most at-risk first. */
  positions: PositionRisk[];
  funding: FundingSummary;
}

/** A hypothetical price move. pct is signed: -0.1 = price falls 10%. */
export interface PriceShock {
  symbol: string;
  pct: number;
}

export interface WhatIfResult {
  shocks: PriceShock[];
  before: AccountRisk;
  after: AccountRisk;
  /** Symbols whose positions would cross into liquidation under the shock. */
  liquidated: string[];
}

/** Current funding for one market, from Phoenix's hourly funding series. */
export interface MarketFunding {
  symbol: string;
  /** Latest settled hourly rate in percent. Positive: longs pay shorts. */
  ratePctHourly: number;
  /** Mean hourly rate over the last 24 settled hours, in percent. */
  avg24hPctHourly: number;
  /** Latest hourly rate annualized (x 24 x 365), in percent. */
  aprPct: number;
  markPrice: number;
  /** Unix ms of the latest settlement. */
  at: number;
}

/** Per-chat preferences. */
export interface ChatSettings {
  /** Alerts are not delivered before this unix ms (0 = not muted). Escalations seen while muted are dropped, not queued. */
  mutedUntil: number;
  /** UTC hour (0-23) for the daily digest; null = off. */
  digestHourUtc: number | null;
  /** UTC date (YYYY-MM-DD) of the last digest sent. */
  lastDigestDate?: string;
}

/** Morning summary for one chat. */
export interface Digest {
  chatId: number;
  at: number;
  wallets: { authority: string; label?: string; risk: AccountRisk }[];
  /** Wallets that could not be read this time. */
  failed: { authority: string; label?: string }[];
}

export type AssetClass = "crypto" | "equities" | "commodities" | "fx" | "other";

/** One stress scenario's outcome for the whole account. */
export interface StressRow {
  /** e.g. "Every position 2σ against you", "Crypto −10%". */
  label: string;
  level: AlertLevel;
  riskTier: RiskTier;
  bufferUsd: number;
  /** Symbols the scenario newly pushes past maintenance (liquidation). */
  liquidated: string[];
}

/** What it takes to bring the most at-risk position back to the target distance. */
export interface SafetyPlan {
  symbol: string;
  side: Side;
  /** Subaccount the deposit must reach: 0 = cross margin, > 0 = isolated (fund it via a transfer into that account). */
  subaccountIndex?: number;
  /** Target level name and distance, e.g. "watch" at 2.5σ. */
  targetLevel: AlertLevel;
  targetDistancePct: number;
  targetSigma: number | null;
  currentDistancePct: number;
  /** USDC to deposit into that position's subaccount; 0 when already there. */
  addCollateralUsd: number;
  /** Fraction (0..1) of the position to close instead, before fees; null when closing 99% would not be enough. */
  reduceFraction: number | null;
}

/** How funding moves the most at-risk position's liquidation price if rates stay where they are. */
export interface FundingDrift {
  symbol: string;
  /** Net funding of that subaccount per day, > 0 received. */
  perDayUsd: number;
  liqNow: number;
  liqIn7d: number;
}

export interface CorrelationPair {
  a: string;
  b: string;
  /** Pearson correlation of hourly returns over the last 7 days. */
  rho: number;
  /** Whether the pair adds risk (concentrates) or offsets it (hedges), given the sides held. */
  effect: "concentrates" | "hedges";
}

export interface ClassExposure {
  assetClass: AssetClass;
  longUsd: number;
  shortUsd: number;
}

export interface RiskAnalysis {
  authority: string;
  at: number;
  stress: StressRow[];
  safety: SafetyPlan | null;
  fundingDrift: FundingDrift | null;
  /** Up to 3 pairs, strongest |rho| first. */
  correlations: CorrelationPair[];
  exposure: ClassExposure[];
}

export type AlertKind = "level_up" | "level_down" | "liquidated";

export interface AlertEvent {
  authority: string;
  at: number;
  kind: AlertKind;
  level: AlertLevel;
  previousLevel: AlertLevel;
  /** The position driving the alert, when there is one. */
  position?: PositionRisk;
  risk: AccountRisk;
}
