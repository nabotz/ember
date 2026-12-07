// Live DataSource over the public Phoenix REST API. Trader state goes through
// the Rise SDK; endpoints the SDK doesn't wrap use plain fetch.
import { createPhoenixClient } from "@ellipsis-labs/rise";
import type { DataSource } from "../core/ports.js";
import type { AccountSnapshot, Candle, FundingPayment, LiquidationEvent } from "../core/types.js";
import {
  lotDecimalsFromMarkets,
  normalizeCandles,
  normalizeFunding,
  normalizeLiquidations,
  normalizeTraderState,
  type LotDecimals,
  type RawCandle,
  type RawFundingEvent,
  type RawLiquidation,
  type RawTraderState,
} from "./normalize.js";

const MIN = 60_000;

/** Tiny TTL cache that also coalesces concurrent loads of the same key. */
class TtlCache<T> {
  #entries = new Map<string, { at: number; value: Promise<T> }>();
  constructor(private ttlMs: number) {}
  get(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.#entries.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value;
    const value = load();
    this.#entries.set(key, { at: Date.now(), value });
    value.catch(() => this.#entries.delete(key));
    return value;
  }
}

export interface LiveSourceOptions {
  apiUrl?: string;
  timeoutMs?: number;
}

export function createLiveSource(opts: LiveSourceOptions = {}): DataSource {
  const apiUrl = opts.apiUrl ?? "https://perp-api.phoenix.trade";
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const client = createPhoenixClient({ apiUrl, ws: false } as Parameters<typeof createPhoenixClient>[0]);

  async function getJson<T>(path: string): Promise<T> {
    const res = await fetch(`${apiUrl}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`Phoenix API ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  const lots = new TtlCache<LotDecimals>(60 * MIN);
  const candles = new TtlCache<Candle[]>(15 * MIN);
  const funding = new TtlCache<FundingPayment[]>(5 * MIN);
  // Short TTL: liquidation history drives the "you got liquidated" alert.
  const liquidations = new TtlCache<LiquidationEvent[]>(30_000);

  const lotDecimals = () =>
    lots.get("markets", async () =>
      lotDecimalsFromMarkets(await getJson<{ symbol: string; baseLotsDecimals: number }[]>("/v1/view/exchange/markets")),
    );

  return {
    kind: "live",
    now: () => Date.now(),

    async getAccount(authority): Promise<AccountSnapshot> {
      const [raw, decimals] = await Promise.all([
        client.api.traders().getTraderStateSnapshot(authority),
        lotDecimals(),
      ]);
      return normalizeTraderState(raw as unknown as RawTraderState, decimals, Date.now());
    },

    getFundingPayments(authority, sinceMs) {
      return funding.get(authority, async () => {
        const out: FundingPayment[] = [];
        let cursor: string | null = null;
        // Paginate back to the cutoff; 20 pages x 500 covers 7d of ~60 markets.
        for (let page = 0; page < 20; page++) {
          const q: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
          const res: { events: RawFundingEvent[]; nextCursor?: string | null; hasMore?: boolean } = await getJson(
            `/v1/users/${authority}/funding-hourly?limit=500${q}`,
          );
          const events = normalizeFunding(res.events);
          out.push(...events);
          if (!res.hasMore || !res.nextCursor || events.some((e) => e.timestamp < sinceMs)) break;
          cursor = res.nextCursor;
        }
        return out.filter((e) => e.timestamp >= sinceMs);
      });
    },

    getCandles(symbol, sinceMs) {
      return candles.get(symbol, async () => {
        const res = await getJson<{ bars: RawCandle[] }>(
          `/v1/candles_v2/${encodeURIComponent(symbol)}?timeframe=1h&from=${sinceMs}&to=${Date.now()}&limit=1000`,
        );
        return normalizeCandles(res.bars);
      });
    },

    getLiquidations(authority) {
      return liquidations.get(authority, async () => {
        const res = await getJson<{ data: RawLiquidation[] }>(`/v1/users/${authority}/liquidation-history?limit=50`);
        return normalizeLiquidations(res.data);
      });
    },
  };
}
