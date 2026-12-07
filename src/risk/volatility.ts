import type { Candle } from "../core/types.js";

/**
 * Realized volatility over a 24h horizon, as a fraction (0.04 = 4%), from
 * hourly close-to-close log returns. Uses the most recent `lookbackHours`
 * bars; returns null with fewer than 24 returns.
 */
export function realizedVol24h(candles: Candle[], lookbackHours = 168): number | null {
  const closes = candles.slice(-(lookbackHours + 1)).map((c) => c.c).filter((c) => c > 0);
  if (closes.length < 25) return null;
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i]! / closes[i - 1]!));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance) * Math.sqrt(24);
}
