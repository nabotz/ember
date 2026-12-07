// Market-wide funding from Phoenix's hourly funding series (one request for every market).
import type { MarketService } from "../core/ports.js";
import type { MarketFunding } from "../core/types.js";

interface RawSeries {
  symbol: string;
  points: { timestamp: number; markPrice: string; fundingAmountPerUnit: string; fundingRate?: string }[];
}

const TTL_MS = 5 * 60_000;

/**
 * Hourly rate in percent = amount per unit / mark x 100. The series' own
 * `fundingRate` field is not usable: on 2026-12-07 it was 100x the hourly
 * percent for SOL and ANT but 1x for AAPL. The amount is rounded to 4
 * decimals, so this is a ranking-grade estimate; single markets use the
 * precise per-market endpoint instead.
 */
const pointRate = (p: RawSeries["points"][number]) => (Number(p.fundingAmountPerUnit) / Number(p.markPrice)) * 100;

export function marketFundingFromSeries(series: RawSeries[]): MarketFunding[] {
  const out: MarketFunding[] = [];
  for (const s of series) {
    const points = [...s.points].sort((a, b) => a.timestamp - b.timestamp);
    const last = points.at(-1);
    if (!last) continue;
    const rate = pointRate(last);
    const window = points.slice(-24).map(pointRate).filter(Number.isFinite);
    if (!Number.isFinite(rate) || window.length === 0) continue;
    out.push({
      symbol: s.symbol,
      ratePctHourly: rate,
      avg24hPctHourly: window.reduce((a, b) => a + b, 0) / window.length,
      aprPct: rate * 24 * 365,
      markPrice: Number(last.markPrice),
      at: last.timestamp * 1000,
    });
  }
  return out;
}

export function createMarketService(opts: { apiUrl?: string; timeoutMs?: number } = {}): MarketService {
  const apiUrl = opts.apiUrl ?? "https://perp-api.phoenix.trade";
  let cache: { at: number; value: Promise<MarketFunding[]> } | undefined;

  async function load(): Promise<MarketFunding[]> {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${apiUrl}/v1/funding/overview`, { signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
      if (res.status === 429 && attempt < 3) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        continue;
      }
      if (!res.ok) throw new Error(`Phoenix API /v1/funding/overview: HTTP ${res.status}`);
      return marketFundingFromSeries(((await res.json()) as { series: RawSeries[] }).series);
    }
  }

  function board(): Promise<MarketFunding[]> {
    if (!cache || Date.now() - cache.at > TTL_MS) {
      const value = load();
      cache = { at: Date.now(), value };
      value.catch(() => (cache = undefined));
    }
    return cache.value;
  }

  async function precise(symbol: string): Promise<MarketFunding | null> {
    const res = await fetch(`${apiUrl}/v1/funding/${encodeURIComponent(symbol)}/rates?limit=24`, {
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    if (!res.ok) return null;
    const rates = ((await res.json()) as { rates?: { timestamp: number; fundingRatePercentage: string }[] }).rates ?? [];
    const sorted = [...rates].sort((a, b) => a.timestamp - b.timestamp);
    const last = sorted.at(-1);
    if (!last) return null;
    const values = sorted.map((r) => Number(r.fundingRatePercentage)).filter(Number.isFinite);
    const rate = Number(last.fundingRatePercentage);
    return { symbol, ratePctHourly: rate, avg24hPctHourly: values.reduce((a, b) => a + b, 0) / values.length, aprPct: rate * 24 * 365, markPrice: 0, at: last.timestamp * 1000 };
  }

  return {
    fundingBoard: board,
    async funding(symbol) {
      const s = symbol.toUpperCase();
      const fromBoard = (await board().catch(() => [])).find((m) => m.symbol.toUpperCase() === s);
      if (!fromBoard) return null; // unknown market
      const exact = await precise(fromBoard.symbol).catch(() => null);
      return exact ? { ...exact, markPrice: fromBoard.markPrice } : fromBoard;
    },
  };
}
