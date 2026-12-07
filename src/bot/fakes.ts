import type { DemoControl, RiskService, Watch, WatchStore } from "../core/ports.js";
import type {
  AccountRisk,
  FundingSummary,
  LiquidationEvent,
  PositionRisk,
  PriceShock,
  WhatIfResult, PricePoint, RiskAnalysis } from "../core/types.js";

const at = Date.parse("2026-12-07T14:10:20.304Z");
const antShort: PositionRisk = {
  subaccountIndex: 0,
  symbol: "ANT",
  side: "short",
  size: 1.74,
  entryPrice: 117.27,
  markPrice: 118.87,
  notionalUsd: 206.8338,
  unrealizedPnlUsd: -2.784,
  liquidationPrice: 214.01,
  distancePct: (214.01 - 118.87) / 118.87,
  distanceSigma: ((214.01 - 118.87) / 118.87) / 0.04,
  vol24h: 0.04,
  level: "ok",
};

export const okRisk: AccountRisk = {
  authority: "Cnu75ynT1caF455m4hxnc7zdVWqeRk6b4Cwkqrq3WX8o",
  at,
  riskTier: "safe",
  level: "ok",
  equityUsd: 174.841845,
  maintenanceMarginUsd: 5.170845,
  bufferUsd: 169.671,
  positions: [antShort],
  funding: {
    last24hUsd: 0.04,
    last7dUsd: -0.18,
    byMarket: [{ symbol: "ANT", last24hUsd: 0.04, last7dUsd: -0.18 }],
    projectedDailyUsd: 0.07,
    daysToEatBuffer: null,
  },
};

const solLong: PositionRisk = {
  subaccountIndex: 0,
  symbol: "SOL",
  side: "long",
  size: 10,
  entryPrice: 191.5,
  markPrice: 180,
  notionalUsd: 1800,
  unrealizedPnlUsd: -115,
  liquidationPrice: 165.24,
  distancePct: 0.082,
  distanceSigma: 1.9,
  vol24h: 0.082 / 1.9,
  level: "danger",
};

export const dangerRisk: AccountRisk = {
  authority: "9NosFAGSqcKKdVnS4qgEmRYpokYmnX8HEPy1tSbcGQHN",
  at,
  riskTier: "atRisk",
  level: "danger",
  equityUsd: 192.6,
  maintenanceMarginUsd: 45,
  bufferUsd: 147.6,
  positions: [solLong, antShort],
  funding: {
    last24hUsd: -2.25,
    last7dUsd: -18.50,
    byMarket: [{ symbol: "SOL", last24hUsd: -2.29, last7dUsd: -18.32 }, ...okRisk.funding.byMarket],
    projectedDailyUsd: -3.60,
    daysToEatBuffer: 41,
  },
};

export const criticalRisk: AccountRisk = {
  ...dangerRisk,
  authority: "BP7sV1VFnbPMPyJX1tZNbXHbZkyLNFEaBWJhyMvkbxKz",
  riskTier: "liquidatable",
  level: "critical",
  equityUsd: 12.6,
  bufferUsd: -32.4,
  positions: [{
    ...solLong,
    markPrice: 162,
    notionalUsd: 1620,
    unrealizedPnlUsd: -295,
    distancePct: 0,
    distanceSigma: 0,
    level: "critical",
  }, antShort],
  funding: { ...dangerRisk.funding, daysToEatBuffer: 0 },
};

export class FakeRiskService implements RiskService {
  constructor(
    private readonly accounts: AccountRisk[] = [okRisk, dangerRisk, criticalRisk],
    private readonly history: LiquidationEvent[] = [],
  ) {}

  private sample(authority: string): AccountRisk | undefined {
    return authority.startsWith("demo:") ? dangerRisk : this.accounts.find((risk) => risk.authority === authority);
  }

  async getRisk(authority: string): Promise<AccountRisk> {
    const sample = this.sample(authority);
    if (!sample) throw new Error("Unknown fake wallet");
    return structuredClone({ ...sample, authority });
  }

  async getFunding(authority: string): Promise<FundingSummary> {
    return (await this.getRisk(authority)).funding;
  }

  async whatIf(authority: string, shocks: PriceShock[]): Promise<WhatIfResult> {
    const before = await this.getRisk(authority);
    const dropsBelowSolThreshold = before.level === "danger" && shocks.some(({ symbol, pct }) => symbol === "SOL" && pct <= -0.082);
    // The canned SOL drop is enough to exercise both outcomes in messaging tests.
    const after = dropsBelowSolThreshold ? structuredClone({ ...criticalRisk, authority }) : before;
    return { before, after, shocks, liquidated: dropsBelowSolThreshold ? ["SOL"] : [] };
  }

  async getLiquidations(authority: string): Promise<LiquidationEvent[]> {
    await this.getRisk(authority);
    return structuredClone(this.history);
  }

  async analyze(authority: string): Promise<RiskAnalysis> {
    const risk = this.sample(authority);
    if (!risk) throw new Error("Unknown fake wallet");
    const worst = risk.positions[0];
    return {
      authority,
      at: risk.at,
      stress: [
        { label: "Every position 1σ against you", level: "danger", riskTier: "safe", bufferUsd: 61, liquidated: [] },
        { label: "Every position 2σ against you", level: "critical", riskTier: "atRisk", bufferUsd: 27, liquidated: [] },
        { label: "Every position 3σ against you", level: "critical", riskTier: "liquidatable", bufferUsd: -4, liquidated: worst ? [worst.symbol] : [] },
        { label: "Crypto −10%", level: "critical", riskTier: "atRisk", bufferUsd: 18, liquidated: [] },
      ],
      safety: worst
        ? {
            symbol: worst.symbol,
            side: worst.side,
            targetLevel: "watch",
            targetDistancePct: 0.155,
            targetSigma: 2.5,
            currentDistancePct: worst.distancePct ?? 0,
            addCollateralUsd: 142.5,
            reduceFraction: 0.35,
          }
        : null,
      fundingDrift: worst ? { symbol: worst.symbol, perDayUsd: -0.94, liqNow: 45.17, liqIn7d: 45.29 } : null,
      correlations: [{ a: "SOL", b: "ETH", rho: 0.86, effect: "concentrates" }],
      exposure: [{ assetClass: "crypto", longUsd: 2471, shortUsd: 0 }],
    };
  }

  async getPriceHistory(authority: string, symbol: string): Promise<PricePoint[]> {
    const position = this.sample(authority)?.positions.find((p) => p.symbol === symbol);
    if (!position) return [];
    // A gentle 24-point drift ending at the current mark.
    return Array.from({ length: 24 }, (_, k) => ({ t: 1_000_000 + k * 3_600_000, price: position.markPrice * (1 + (23 - k) * 0.004) }));
  }
}

export class MemoryWatchStore implements WatchStore {
  private readonly entries: Watch[] = [];

  async list(): Promise<Watch[]> {
    return structuredClone(this.entries);
  }

  async listByChat(chatId: number): Promise<Watch[]> {
    return structuredClone(this.entries.filter((watch) => watch.chatId === chatId));
  }

  async add(watch: Watch): Promise<void> {
    const index = this.entries.findIndex((item) => item.chatId === watch.chatId && item.authority === watch.authority);
    if (index < 0) this.entries.push({ ...watch });
    else this.entries[index] = { ...watch };
  }

  async remove(chatId: number, authority: string): Promise<boolean> {
    const index = this.entries.findIndex((watch) => watch.chatId === chatId && watch.authority === authority);
    if (index < 0) return false;
    this.entries.splice(index, 1);
    return true;
  }
}

export class FakeDemoControl implements DemoControl {
  start(chatId: number): string {
    return `demo:${chatId}`;
  }

  isDemo(authority: string): boolean {
    return authority.startsWith("demo:");
  }
}
