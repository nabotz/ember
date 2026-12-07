import type { DataSource, RiskOptions, RiskService } from "../core/ports.js";
import { RISK_TIERS, type AccountSnapshot } from "../core/types.js";
import { assessRisk } from "./engine.js";
import { classExposure, correlations, fundingDrift, safetyPlan, stressTest } from "./analysis.js";
import { applyShocks } from "./margin-model.js";
import { realizedVol24h } from "./volatility.js";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const LIQUIDATABLE = RISK_TIERS.indexOf("liquidatable");
/** Volatility is fetched for at most this many markets per wallet, closest to liquidation first. */
const MAX_VOL_SYMBOLS = 12;

/** Symbols ordered by how close their nearest position is to liquidation (percent). */
function symbolsByCloseness(snapshot: AccountSnapshot): string[] {
  const best = new Map<string, number>();
  for (const p of snapshot.subaccounts.flatMap((s) => s.positions)) {
    const d = p.liquidationPrice && p.markPrice > 0
      ? Math.abs(p.markPrice - p.liquidationPrice) / p.markPrice
      : Infinity;
    best.set(p.symbol, Math.min(best.get(p.symbol) ?? Infinity, d));
  }
  return [...best].sort((a, b) => a[1] - b[1]).map(([s]) => s);
}

export function createRiskService(source: DataSource): RiskService {
  async function load(authority: string, opts: RiskOptions = {}) {
    const now = source.now();
    const snapshot = await source.getAccount(authority);
    // Whale wallets hold 100+ markets; vol beyond the closest few changes no alert, so cap the fetches.
    const symbols = symbolsByCloseness(snapshot).slice(0, MAX_VOL_SYMBOLS);
    const [funding, vols] = await Promise.all([
      opts.funding === false
        ? []
        : source.getFundingPayments(authority, now - 7 * DAY).catch((err) => {
        console.warn(`funding history unavailable for ${authority}:`, (err as Error).message);
        return [];
      }),
      Promise.all(
        symbols.map(async (sym) => {
          const candles = await source.getCandles(sym, now - 8 * DAY).catch(() => []);
          return [sym, candles] as const;
        }),
      ),
    ]);
    const candles = Object.fromEntries(vols);
    return {
      snapshot,
      funding,
      candles,
      vols: Object.fromEntries(vols.map(([sym, c]) => [sym, realizedVol24h(c)])),
      now,
    };
  }

  const assess = (snapshot: AccountSnapshot, ctx: Awaited<ReturnType<typeof load>>) =>
    assessRisk({ snapshot, vols: ctx.vols, funding: ctx.funding, now: ctx.now });

  return {
    async getRisk(authority, opts) {
      const ctx = await load(authority, opts);
      return assess(ctx.snapshot, ctx);
    },
    async getFunding(authority) {
      const ctx = await load(authority);
      return assess(ctx.snapshot, ctx).funding;
    },
    async whatIf(authority, shocks) {
      const ctx = await load(authority);
      const shocked = applyShocks(ctx.snapshot, shocks);
      // Only subaccounts the shock newly pushes past maintenance.
      const wasLiquidatable = new Set(
        ctx.snapshot.subaccounts.filter((s) => RISK_TIERS.indexOf(s.riskTier) >= LIQUIDATABLE).map((s) => s.index),
      );
      const liquidated = shocked.subaccounts
        .filter((s) => RISK_TIERS.indexOf(s.riskTier) >= LIQUIDATABLE && !wasLiquidatable.has(s.index))
        .flatMap((s) => s.positions.map((p) => p.symbol));
      return { shocks, before: assess(ctx.snapshot, ctx), after: assess(shocked, ctx), liquidated };
    },
    getLiquidations: (authority) => source.getLiquidations(authority),
    async analyze(authority) {
      const ctx = await load(authority);
      const classes = (await source.getAssetClasses?.().catch(() => ({}))) ?? {};
      const input = { ...ctx, classes };
      const worst = assess(ctx.snapshot, ctx).positions[0];
      return {
        authority,
        at: ctx.snapshot.takenAt,
        stress: stressTest(input),
        safety: safetyPlan(input, worst),
        fundingDrift: fundingDrift(input, worst),
        correlations: correlations(input),
        exposure: classExposure(input),
      };
    },
    async getPriceHistory(authority, symbol) {
      try {
        if (source.getPriceHistory) return await source.getPriceHistory(authority, symbol);
        const now = source.now();
        const candles = await source.getCandles(symbol, now - 49 * HOUR);
        // A close belongs to the end of its bar.
        return candles.filter((c) => c.t >= now - 49 * HOUR).map((c) => ({ t: c.t + HOUR, price: c.c }));
      } catch {
        return [];
      }
    },
  };
}

/** Sends demo authorities to the replay service and everything else to live. */
export function createRoutingRiskService(opts: {
  live: RiskService;
  demo: RiskService;
  isDemo: (authority: string) => boolean;
}): RiskService {
  const pick = (a: string) => (opts.isDemo(a) ? opts.demo : opts.live);
  return {
    getRisk: (a, o) => pick(a).getRisk(a, o),
    getFunding: (a) => pick(a).getFunding(a),
    whatIf: (a, shocks) => pick(a).whatIf(a, shocks),
    getLiquidations: (a) => pick(a).getLiquidations(a),
    getPriceHistory: (a, s) => pick(a).getPriceHistory(a, s),
    analyze: (a) => pick(a).analyze(a),
  };
}
