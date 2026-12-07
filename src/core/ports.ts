// Interfaces between layers. Implementations live elsewhere:
//   DataSource   -> src/data/ (live Phoenix REST, replay)
//   RiskService  -> src/risk/
//   WatchStore   -> src/store/
//   AlertSink    -> src/bot/ (Telegram), tests
// Changing this file changes the contract between agents: coordinate first.
import type {
  AccountRisk,
  AccountSnapshot,
  AlertEvent,
  PricePoint,
  ChatSettings,
  Digest,
  MarketFunding,
  AssetClass,
  RiskAnalysis,
  Candle,
  FundingPayment,
  FundingSummary,
  LiquidationEvent,
  PriceShock,
  WhatIfResult,
} from "./types.js";

export interface DataSource {
  readonly kind: "live" | "replay";
  /** Current time for this source; replay sources return the replay clock. */
  now(): number;
  getAccount(authority: string): Promise<AccountSnapshot>;
  getFundingPayments(authority: string, sinceMs: number): Promise<FundingPayment[]>;
  /** Hourly candles, oldest first. */
  getCandles(symbol: string, sinceMs: number): Promise<Candle[]>;
  getLiquidations(authority: string): Promise<LiquidationEvent[]>;
  /**
   * Recent mark-price path for charts, oldest first. Optional: sources without
   * it fall back to hourly candle closes. Replay returns the scenario path so far.
   */
  getPriceHistory?(authority: string, symbol: string): Promise<PricePoint[]>;
  /** Asset class per market symbol (crypto, equities, ...). */
  getAssetClasses?(): Promise<Record<string, AssetClass>>;
}

export interface RiskOptions {
  /** Skip funding history (cheaper; funding summary comes back empty). Default true. */
  funding?: boolean;
}

export interface RiskService {
  getRisk(authority: string, opts?: RiskOptions): Promise<AccountRisk>;
  getFunding(authority: string): Promise<FundingSummary>;
  whatIf(authority: string, shocks: PriceShock[]): Promise<WhatIfResult>;
  getLiquidations(authority: string): Promise<LiquidationEvent[]>;
  /** Price path for a chart (last ~48h live; scenario path for demo), oldest first. Never throws: [] when unknown. */
  getPriceHistory(authority: string, symbol: string): Promise<PricePoint[]>;
  /** Stress test, safety plan, funding drift, correlations and exposure. */
  analyze(authority: string): Promise<RiskAnalysis>;
}

export interface Watch {
  chatId: number;
  authority: string;
  /** Optional label the user gave the wallet. */
  label?: string;
  /** true when this watch runs on the replay source (/demo). */
  demo: boolean;
  createdAt: number;
}

export interface WatchStore {
  list(): Promise<Watch[]>;
  listByChat(chatId: number): Promise<Watch[]>;
  add(watch: Watch): Promise<void>;
  remove(chatId: number, authority: string): Promise<boolean>;
}

/** Input for an image risk card. */
export interface CardInput {
  risk: AccountRisk;
  /** Wallet label shown in the header (e.g. "Demo", "Radar #1"). */
  label?: string;
  /** Price paths keyed by symbol; at least the most at-risk position's symbol when available. */
  history: Record<string, PricePoint[]>;
  /** When set, the card is an alert card with a banner for this event. */
  alert?: AlertEvent;
  /** Demo/replay account: the card must say so. */
  demo: boolean;
}

export interface CardRenderer {
  /** PNG bytes of a phone-friendly risk card. */
  riskCard(input: CardInput): Promise<Uint8Array>;
}

export const DEFAULT_CHAT_SETTINGS: ChatSettings = { mutedUntil: 0, digestHourUtc: 1 }; // 01:00 UTC = 08:00 WIB

export interface SettingsStore {
  get(chatId: number): Promise<ChatSettings>;
  update(chatId: number, patch: Partial<ChatSettings>): Promise<ChatSettings>;
}

/** Market-wide data that is not tied to a wallet. */
export interface MarketService {
  /** Null for an unknown symbol. */
  funding(symbol: string): Promise<MarketFunding | null>;
  /** Every market, unsorted. */
  fundingBoard(): Promise<MarketFunding[]>;
}

export interface DigestSink {
  sendDigest(digest: Digest): Promise<void>;
}

export interface AlertSink {
  send(chatId: number, event: AlertEvent): Promise<void>;
}

/**
 * Replay sessions for /demo. Each chat gets its own scenario clock, exposed as
 * a pseudo-authority ("demo:<chatId>") that RiskService resolves to the
 * replay source. The bot never touches replay data directly.
 */
export interface DemoControl {
  /** Starts (or restarts from t=0) a replay session; returns the authority to watch. */
  start(chatId: number): string;
  isDemo(authority: string): boolean;
}
