// One-shot trader discovery: find real Phoenix wallets holding open positions
// and rank them by distance to liquidation. Read-only, no signing.
//
// Usage:
//   npm run find-traders
//   npm run find-traders -- --fills 20
//   npm run find-traders -- --symbols SOL,BTC --fills 100 --rpc https://...
//
// Fills carry no wallet, so we go fills -> transaction logs -> trader PDA ->
// authority (see src/discover/discover.ts). Every discovered authority is then
// scored with the same risk engine the bot uses, so the numbers here are the
// numbers the bot would show.
//
// The default RPC is the public mainnet endpoint, which throttles
// getTransaction hard (expect many skipped signatures). Set SOLANA_RPC_URL or
// pass --rpc to a dedicated endpoint for a full run; the run is still correct
// with a throttled one, just shallower.
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { JsonKvStore } from "../src/store/json-kv-store.js";
import { discoverAuthorities } from "../src/discover/discover.js";
import {
  lotDecimalsFromMarkets,
  normalizeTraderState,
  type RawTraderState,
} from "../src/data/normalize.js";
import { assessRisk } from "../src/risk/engine.js";
import type { AccountRisk } from "../src/core/types.js";

const DEFAULT_SYMBOLS = ["SOL", "BTC", "ETH", "ANT", "HYPE"];
const DEFAULT_API = "https://perp-api.phoenix.trade";
const DEFAULT_RPC = "https://api.mainnet-beta.solana.com";
const REQUEST_TIMEOUT_MS = 10_000;
const STATE_CONCURRENCY = 3;
/** Positions shown per wallet in the table; market makers hold 100+. */
const MAX_POSITIONS_SHOWN = 4;
// --- args -------------------------------------------------------------------

interface Args {
  symbols: string[];
  fills: number;
  rpc: string;
  api: string;
  out: string;
}

function parseArgs(argv: string[]): Args {
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    if (i === -1) return undefined;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) throw new Error(`--${name} needs a value`);
    return value;
  };

  const symbols = (flag("symbols") ?? DEFAULT_SYMBOLS.join(","))
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);
  if (symbols.length === 0) throw new Error("--symbols is empty");

  const rawFills = flag("fills") ?? "50";
  const fills = Number(rawFills);
  if (!Number.isInteger(fills) || fills < 1) throw new Error(`--fills must be a positive integer, got ${rawFills}`);

  return {
    symbols,
    fills,
    rpc: flag("rpc") ?? process.env["SOLANA_RPC_URL"] ?? DEFAULT_RPC,
    api: process.env["PHOENIX_API_URL"] ?? DEFAULT_API,
    out: join(process.env["DATA_DIR"] ?? "./data", "traders.json"),
  };
}

// --- Phoenix / RPC I/O ------------------------------------------------------

const API_ATTEMPTS = 4;
const API_BASE_BACKOFF_MS = 1_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * GET a Phoenix endpoint, retrying on 429/5xx. Public REST is rate limited
 * per IP, so a burst of trader-state calls will get throttled.
 */
async function getJson(url: string): Promise<unknown> {
  let backoff = API_BASE_BACKOFF_MS;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (res.ok) return res.json();
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= API_ATTEMPTS) throw new Error(`${url} -> HTTP ${res.status}`);
    await sleep(backoff + Math.random() * backoff * 0.5);
    backoff *= 2;
  }
}

/** Runs `worker` over `items` with at most `limit` in flight. */
async function mapLimit<T, R>(items: readonly T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
      for (;;) {
        const i = next++;
        if (i >= items.length) return;
        results[i] = await worker(items[i]!);
      }
    }),
  );
  return results;
}

// --- formatting (this CLI is the only place numbers become text) -------------

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
const amount = (x: number) => (x >= 1000 ? x.toFixed(0) : x >= 1 ? x.toFixed(2) : x.toPrecision(3));

function describePositions(risk: AccountRisk): string {
  if (risk.positions.length === 0) return "-";
  // Closest to liquidation first, because that is what this table is about.
  const byDistance = [...risk.positions].sort(
    (a, b) => (a.distancePct ?? Infinity) - (b.distancePct ?? Infinity),
  );
  const shown = byDistance.slice(0, MAX_POSITIONS_SHOWN).map((p) => `${p.symbol} ${p.side} ${amount(p.size)}`);
  const rest = risk.positions.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} +${rest} more` : shown.join(", ");
}

/** Smallest distancePct across positions; null when no position has a liq price. */
function closestDistance(risk: AccountRisk): number | null {
  let best: number | null = null;
  for (const p of risk.positions) {
    if (p.distancePct === null) continue;
    if (best === null || p.distancePct < best) best = p.distancePct;
  }
  return best;
}

interface Row {
  authority: string;
  risk: AccountRisk;
  distance: number | null;
}

const LEVEL_ORDER = ["ok", "watch", "warning", "danger", "critical"] as const;

function sortRows(rows: Row[]): Row[] {
  return [...rows].sort((a, b) => {
    // Closest to liquidation first; unknown distance goes last.
    const da = a.distance ?? Infinity;
    const db = b.distance ?? Infinity;
    if (da !== db) return da - db;
    const la = LEVEL_ORDER.indexOf(a.risk.level);
    const lb = LEVEL_ORDER.indexOf(b.risk.level);
    if (la !== lb) return lb - la;
    return b.risk.positions.length - a.risk.positions.length;
  });
}

function printTable(rows: Row[]): void {
  const header = ["AUTHORITY", "POSITIONS", "TIER", "LEVEL", "DIST"];
  const body = rows.map((r) => [
    r.authority,
    describePositions(r.risk),
    r.risk.riskTier,
    r.risk.level,
    r.distance === null ? "-" : pct(r.distance),
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((row) => row[i]!.length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd();

  console.log(line(header));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of body) console.log(line(row));
}

// --- main -------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const verbose = process.argv.includes("--verbose");
  const log = (msg: string) => {
    if (verbose) console.log(`[discover] ${msg}`);
  };

  console.log(`symbols: ${args.symbols.join(",")}  fills/market: ${args.fills}`);
  console.log(`rpc: ${args.rpc}`);
  console.log(`api: ${args.api}\n`);
  const cache = new JsonKvStore<string>(join(process.env["DATA_DIR"] ?? "./data", "pda-authority-cache.json"));

  const authorities = await discoverAuthorities({
    apiUrl: args.api,
    rpcUrl: args.rpc,
    symbols: args.symbols,
    fillsPerMarket: args.fills,
    cache,
    concurrency: 3,
    log,
  });
  console.log(`discovered ${authorities.length} wallet(s) from ${args.symbols.length} market(s)\n`);
  if (authorities.length === 0) {
    console.log("no wallets found; try more markets or a higher --fills, or a dedicated RPC url (--rpc)");
  }

  const markets = (await getJson(`${args.api}/v1/view/exchange/markets`)) as {
    symbol: string;
    baseLotsDecimals: number;
  }[];
  const lotDecimals = lotDecimalsFromMarkets(markets);

  const now = Date.now();
  const scored = await mapLimit(authorities, STATE_CONCURRENCY, async (authority): Promise<Row | null> => {
    try {
      const state = (await getJson(`${args.api}/v1/trader/state/${authority}`)) as RawTraderState;
      const snapshot = normalizeTraderState(state, lotDecimals, now);
      // No vol and no funding here on purpose: this is a fast snapshot, and the
      // engine's percent ladder ranks wallets without historical data.
      const risk = assessRisk({ snapshot, vols: {}, funding: [], now });
      if (risk.positions.length === 0) {
        log(`${authority}: no open positions`);
        return null;
      }
      return { authority, risk, distance: closestDistance(risk) };
    } catch (err) {
      log(`${authority}: skipped (${err instanceof Error ? err.message : String(err)})`);
      return null;
    }
  });

  const rows = sortRows(scored.filter((r): r is Row => r !== null));
  const withPositions = rows.length;

  console.log(
    `\n${withPositions} wallet(s) with open positions, closest to liquidation first\n`,
  );
  if (rows.length > 0) printTable(rows);
  else console.log("(nothing to show)");

  const payload = {
    generatedAt: new Date(now).toISOString(),
    source: { api: args.api, symbols: args.symbols, fillsPerMarket: args.fills },
    discovered: authorities.length,
    withPositions,
    traders: rows.map((r) => ({
      authority: r.authority,
      riskTier: r.risk.riskTier,
      level: r.risk.level,
      equityUsd: r.risk.equityUsd,
      bufferUsd: r.risk.bufferUsd,
      closestDistancePct: r.distance,
      positions: r.risk.positions.map((p) => ({
        symbol: p.symbol,
        side: p.side,
        size: p.size,
        markPrice: p.markPrice,
        liquidationPrice: p.liquidationPrice,
        distancePct: p.distancePct,
      })),
    })),
  };
  await mkdir(dirname(args.out), { recursive: true });
  await writeFile(args.out, JSON.stringify(payload, null, 2) + "\n");
  console.log(`\nwrote ${rows.length} trader(s) to ${args.out}`);
}

await main();