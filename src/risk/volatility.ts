import type { Candle } from "../core/types.js";

const HOUR = 3_600_000;

/**
 * Realized volatility over a 24h horizon, as a fraction (0.04 = 4%), from
 * hourly close-to-close log returns within the last `lookbackHours`. Only
 * consecutive bars count: a gap (market closed, missing data) would otherwise
 * squeeze a multi-hour move into one "hourly" return. Null with fewer than
 * 24 usable returns.
 */
export function realizedVol24h(candles: Candle[], lookbackHours = 168): number | null {
  const bars = candles.filter((c) => c.c > 0).slice(-(lookbackHours + 1));
  const rets: number[] = [];
  for (let i = 1; i < bars.length; i++) {
    if (bars[i]!.t - bars[i - 1]!.t !== HOUR) continue;
    rets.push(Math.log(bars[i]!.c / bars[i - 1]!.c));
  }
  if (rets.length < 24) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance) * Math.sqrt(24);
}
