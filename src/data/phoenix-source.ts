// Live DataSource over the public Phoenix REST API. Trader state goes through
// the Rise SDK; endpoints the SDK doesn't wrap use plain fetch.
import { createPhoenixClient } from "@ellipsis-labs/rise";
import type { DataSource } from "../core/ports.js";
import type { AccountSnapshot, Candle, FundingPayment, LiquidationEvent } from "../core/types.js";
import {
  assetClassesFromMarkets,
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
  /** Max Phoenix requests in flight at once (shared by alerts, bot and radar). */
  maxConcurrent?: number;
}

/** Thrown for non-2xx responses; carries what the 429 retry needs. */
class HttpError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterSeconds?: number) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Bounds concurrency, and retries rate-limited calls honoring Retry-After. */
function createGate(maxConcurrent: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  async function slot<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= maxConcurrent) await new Promise<void>((r) => queue.push(r));
    else active++;
    try {
      return await fn();
    } finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  }
  return async function run<T>(fn: () => Promise<T>, tries = 4): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await slot(fn);
      } catch (err) {
        const e = err as { status?: number; retryAfterSeconds?: number };
        if (e.status !== 429 || attempt >= tries - 1) throw err;
        const backoff = e.retryAfterSeconds ? e.retryAfterSeconds * 1000 : 500 * 2 ** attempt;
        await sleep(Math.min(backoff, 10_000) + Math.random() * 250);
      }
    }
  };
}

export function createLiveSource(opts: LiveSourceOptions = {}): DataSource {
  const apiUrl = opts.apiUrl ?? "https://perp-api.phoenix.trade";
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const client = createPhoenixClient({ apiUrl, ws: false } as Parameters<typeof createPhoenixClient>[0]);
  const gate = createGate(opts.maxConcurrent ?? 4);

  function getJson<T>(path: string): Promise<T> {
    return gate(async () => {
      const res = await fetch(`${apiUrl}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        const retryAfter = Number(res.headers.get("retry-after"));
        throw new HttpError(`Phoenix API ${path}: HTTP ${res.status}`, res.status, retryAfter > 0 ? retryAfter : undefined);
      }
      return (await res.json()) as T;
    });
  }

  type RawMarket = { symbol: string; baseLotsDecimals: number; metadata?: { assetClass?: string | null } | null };
  const marketList = new TtlCache<RawMarket[]>(60 * MIN);
  const lots = new TtlCache<LotDecimals>(60 * MIN);
  const candles = new TtlCache<Candle[]>(15 * MIN);
  const funding = new TtlCache<FundingPayment[]>(5 * MIN);
  // Short TTL: liquidation history drives the "you got liquidated" alert.
  const liquidations = new TtlCache<LiquidationEvent[]>(30_000);

  const markets = () => marketList.get("markets", () => getJson<RawMarket[]>("/v1/view/exchange/markets"));
  const lotDecimals = () => lots.get("markets", async () => lotDecimalsFromMarkets(await markets()));

  return {
    kind: "live",
    now: () => Date.now(),

    async getAccount(authority): Promise<AccountSnapshot> {
      const [raw, decimals] = await Promise.all([
        gate(() => client.api.traders().getTraderStateSnapshot(authority)),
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

    async getAssetClasses() {
      return assetClassesFromMarkets(await markets());
    },

    getLiquidations(authority) {
      return liquidations.get(authority, async () => {
        const res = await getJson<{ data: RawLiquidation[] }>(`/v1/users/${authority}/liquidation-history?limit=50`);
        return normalizeLiquidations(res.data);
      });
    },
  };
}
