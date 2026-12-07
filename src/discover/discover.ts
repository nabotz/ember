// Trader discovery: Phoenix fills have no wallet, so we walk from fills to
// transactions to trader PDAs to authorities.
//
//   1. GET {apiUrl}/v1/trades/{symbol}/fills?limit=N   -> transactionSignature
//   2. RPC getTransaction(signature)                   -> trader PDA in logs
//   3. GET {apiUrl}/v1/view/trader/{pda}               -> authority (wallet)
//
// The transaction signers are relayers/session keys, never the authority:
// step 3 is the only place a wallet comes from.
import type { JsonKvStore } from "../store/json-kv-store.js";
import { traderPdasFromLogs } from "./logs.js";

const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_CONCURRENCY = 3;
/** 1 initial try + 3 retries on RPC 429. */
const MAX_ATTEMPTS = 4;
/** The public mainnet endpoint throttles hard, so back off generously. */
const BASE_BACKOFF_MS = 1_500;
const MAX_BACKOFF_MS = 15_000;

/** Exponential backoff with jitter, so parallel callers do not retry in lockstep. */
function backoffMs(attempt: number, base: number): number {
  const exponential = base * 2 ** (attempt - 1);
  const jitter = Math.random() * exponential * 0.5;
  return Math.min(Math.round(exponential + jitter), MAX_BACKOFF_MS);
}

export interface DiscoverOptions {
  apiUrl: string;
  rpcUrl: string;
  symbols: string[];
  fillsPerMarket: number;
  /** PDA -> authority cache; a hit skips the /v1/view/trader lookup. */
  cache?: JsonKvStore<string>;
  concurrency?: number;
  log?: (msg: string) => void;
  /**
   * Backoff base in ms. Not part of the original contract: it exists so unit
   * tests exercise the retry path without waiting. Defaults to 1.5s.
   */
  baseBackoffMs?: number;
}

const sleep = (ms: number) => (ms <= 0 ? Promise.resolve() : new Promise((r) => setTimeout(r, ms)));

/** Fetches JSON with a hard 10s timeout; throws HttpError on a non-2xx status. */
async function getJson(url: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) throw new HttpError(res.status, `${url} -> HTTP ${res.status}`);
  return res.json();
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

const isRateLimited = (err: unknown) =>
  err instanceof HttpError && (err.status === 429 || err.status === 503);

/** Runs `worker` over `items` with at most `limit` in flight, preserving order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!);
    }
  });
  await Promise.all(runners);
  return results;
}

function signaturesFromFills(raw: unknown): string[] {
  const data = (raw as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const out: string[] = [];
  for (const fill of data) {
    const sig = (fill as { transactionSignature?: unknown })?.transactionSignature;
    if (typeof sig === "string" && sig.length > 0) out.push(sig);
  }
  return out;
}

/** Trader PDAs in one transaction, retrying on RPC rate limits. */
async function pdasForSignature(
  rpcUrl: string,
  signature: string,
  opts: { log: (msg: string) => void; baseBackoffMs: number },
): Promise<string[]> {
  let backoff = opts.baseBackoffMs;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const raw = await getJson(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getTransaction",
          params: [signature, { encoding: "json", maxSupportedTransactionVersion: 0 }],
        }),
      });
      const response = raw as {
        error?: { code?: number; message?: string };
        result?: { meta?: { logMessages?: string[] } | null } | null;
      };
      // The public endpoint reports throttling as a JSON-RPC error body with
      // HTTP 200, so both shapes have to be treated as rate limits.
      const rpcCode = response.error?.code;
      if (rpcCode !== undefined) {
        if (rpcCode === 429 || rpcCode === -32005) {
          throw new HttpError(429, `RPC ${rpcCode}: ${response.error?.message}`);
        }
        opts.log(`rpc error for ${signature}: ${response.error?.message ?? rpcCode}`);
        return [];
      }
      const logs = response.result?.meta?.logMessages ?? [];
      return traderPdasFromLogs(logs);
    } catch (err) {
      if (isRateLimited(err) && attempt < MAX_ATTEMPTS) {
        opts.log(`rpc 429 on ${signature.slice(0, 12)}… retry ${attempt}/${MAX_ATTEMPTS - 1} in ${backoff}ms`);
        await sleep(backoff);
        backoff = backoffMs(attempt + 1, opts.baseBackoffMs);
        continue;
      }
      opts.log(`skip ${signature.slice(0, 12)}…: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }
  return [];
}

/** Resolves a trader PDA to its authority (wallet), or null when unknown. */
async function authorityForPda(
  apiUrl: string,
  pda: string,
  log: (msg: string) => void,
): Promise<string | null> {
  try {
    const raw = await getJson(`${apiUrl}/v1/view/trader/${pda}`);
    const authority = (raw as { authority?: unknown } | null)?.authority;
    if (typeof authority === "string" && authority.length > 0 && !(raw as { error?: unknown }).error) {
      return authority;
    }
    log(`trader ${pda} not found`);
    return null;
  } catch (err) {
    // 404 = "Trader not found": a PDA with no positions yet, not an error.
    if (err instanceof HttpError && err.status === 404) return null;
    log(`lookup failed for ${pda}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * Discovers the wallets behind recent Phoenix fills.
 *
 * Reads the last `fillsPerMarket` fills of every symbol, resolves their
 * transactions to trader PDAs, and maps each PDA to its authority. Any single
 * failure (bad signature, RPC timeout, unknown trader) is logged and skipped;
 * the call only rejects when it is misconfigured. Authorities come back
 * deduped, in discovery order.
 */
export async function discoverAuthorities(opts: DiscoverOptions): Promise<string[]> {
  const log = opts.log ?? (() => {});
  const concurrency = Math.max(1, opts.concurrency ?? DEFAULT_CONCURRENCY);
  const baseBackoffMs = opts.baseBackoffMs ?? BASE_BACKOFF_MS;
  const apiUrl = opts.apiUrl.replace(/\/+$/, "");
  const rpcUrl = opts.rpcUrl;

  // 1. Fills per market -> unique signatures.
  const fillLists = await mapLimit([...new Set(opts.symbols)], concurrency, async (symbol) => {
    const limit = Math.max(1, Math.trunc(opts.fillsPerMarket));
    try {
      const raw = await getJson(`${apiUrl}/v1/trades/${encodeURIComponent(symbol)}/fills?limit=${limit}`);
      const sigs = signaturesFromFills(raw);
      log(`${symbol}: ${sigs.length} fills`);
      return sigs;
    } catch (err) {
      log(`${symbol}: fills failed (${err instanceof Error ? err.message : String(err)})`);
      return [];
    }
  });
  const signatures = [...new Set(fillLists.flat())];
  if (signatures.length === 0) return [];

  // 2. Known PDA -> authority pairs, so a rerun skips the lookup API call.
  const cached = new Map<string, string>();
  if (opts.cache) {
    for (const key of await opts.cache.keys()) {
      const authority = await opts.cache.get(key);
      if (authority) cached.set(key, authority);
    }
    log(`cache: ${cached.size} known trader PDA(s)`);
  }

  // 3. Signatures -> trader PDAs. The RPC is still needed on a cache hit: the
  // fills endpoint gives signatures, not PDAs.
  const txPdas = await mapLimit(signatures, concurrency, (signature) =>
    pdasForSignature(rpcUrl, signature, { log, baseBackoffMs }),
  );
  const pdaSet = new Set(txPdas.flat());
  log(`resolved ${pdaSet.size} trader PDA(s) from ${signatures.length} transaction(s)`);

  if (pdaSet.size === 0) return [];

  // 4. PDAs -> authorities, skipping the ones the cache already answered.
  const authorities = new Set<string>();
  for (const pda of pdaSet) {
    const hit = cached.get(pda);
    if (hit) authorities.add(hit);
  }
  const toResolve = [...pdaSet].filter((pda) => !cached.has(pda));
  log(`looking up ${toResolve.length} new trader PDA(s)`);

  const resolved = await mapLimit(toResolve, concurrency, async (pda) => {
    const authority = await authorityForPda(apiUrl, pda, log);
    if (authority && opts.cache) await opts.cache.set(pda, authority);
    return authority;
  });
  for (const authority of resolved) if (authority) authorities.add(authority);

  return [...authorities];
}