import type { DataSource, RiskService } from "../core/ports.js";
import { RISK_TIERS, type AccountSnapshot } from "../core/types.js";
import { assessRisk } from "./engine.js";
import { applyShocks } from "./margin-model.js";
import { realizedVol24h } from "./volatility.js";

const DAY = 86_400_000;
const LIQUIDATABLE = RISK_TIERS.indexOf("liquidatable");

export function createRiskService(source: DataSource): RiskService {
  async function load(authority: string) {
    const now = source.now();
    const snapshot = await source.getAccount(authority);
    const symbols = [...new Set(snapshot.subaccounts.flatMap((s) => s.positions.map((p) => p.symbol)))];
    const [funding, vols] = await Promise.all([
      source.getFundingPayments(authority, now - 7 * DAY).catch((err) => {
        console.warn(`funding history unavailable for ${authority}:`, (err as Error).message);
        return [];
      }),
      Promise.all(
        symbols.map(async (sym) => {
          const candles = await source.getCandles(sym, now - 8 * DAY).catch(() => []);
          return [sym, realizedVol24h(candles)] as const;
        }),
      ),
    ]);
    return { snapshot, funding, vols: Object.fromEntries(vols), now };
  }

  const assess = (snapshot: AccountSnapshot, ctx: Awaited<ReturnType<typeof load>>) =>
    assessRisk({ snapshot, vols: ctx.vols, funding: ctx.funding, now: ctx.now });

  return {
    async getRisk(authority) {
      const ctx = await load(authority);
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
    getRisk: (a) => pick(a).getRisk(a),
    getFunding: (a) => pick(a).getFunding(a),
    whatIf: (a, shocks) => pick(a).whatIf(a, shocks),
    getLiquidations: (a) => pick(a).getLiquidations(a),
  };
}
