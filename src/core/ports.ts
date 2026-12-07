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
}

export interface RiskService {
  getRisk(authority: string): Promise<AccountRisk>;
  getFunding(authority: string): Promise<FundingSummary>;
  whatIf(authority: string, shocks: PriceShock[]): Promise<WhatIfResult>;
  getLiquidations(authority: string): Promise<LiquidationEvent[]>;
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

export interface AlertSink {
  send(chatId: number, event: AlertEvent): Promise<void>;
}
