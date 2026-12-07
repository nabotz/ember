import type { FundingPayment, FundingSummary } from "../core/types.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Summarizes hourly funding payments (> 0 received, < 0 paid) as of `now`.
 * Projection extrapolates the latest settled hour over a day, which is how a
 * trader reads "what is this position costing me right now".
 */
export function summarizeFunding(
  payments: FundingPayment[],
  now: number,
  bufferUsd: number,
  openSymbols: string[],
): FundingSummary {
  const byMarket = new Map<string, { last24hUsd: number; last7dUsd: number }>();
  let last24hUsd = 0;
  let last7dUsd = 0;
  for (const p of payments) {
    const age = now - p.timestamp;
    if (age < 0 || age > 7 * DAY) continue;
    const m = byMarket.get(p.symbol) ?? { last24hUsd: 0, last7dUsd: 0 };
    m.last7dUsd += p.amountUsd;
    last7dUsd += p.amountUsd;
    if (age <= DAY) {
      m.last24hUsd += p.amountUsd;
      last24hUsd += p.amountUsd;
    }
    byMarket.set(p.symbol, m);
  }

  // Latest settled hour, only for markets still open.
  const open = new Set(openSymbols);
  const recent = payments.filter((p) => open.has(p.symbol) && now - p.timestamp <= 2 * HOUR);
  const latestTs = Math.max(-Infinity, ...recent.map((p) => p.timestamp));
  const projectedDailyUsd = recent.filter((p) => p.timestamp === latestTs).reduce((a, p) => a + p.amountUsd, 0) * 24;

  const daysToEatBuffer = projectedDailyUsd < 0 && bufferUsd > 0 ? bufferUsd / -projectedDailyUsd : null;

  return {
    last24hUsd,
    last7dUsd,
    byMarket: [...byMarket.entries()]
      .map(([symbol, v]) => ({ symbol, ...v }))
      .sort((a, b) => a.last7dUsd - b.last7dUsd),
    projectedDailyUsd,
    daysToEatBuffer,
  };
}
