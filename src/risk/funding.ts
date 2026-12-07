import type { FundingPayment, FundingSummary, Side } from "../core/types.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** A market's newest settled rate older than this is too stale to project. */
const RATE_MAX_AGE = 3 * HOUR;

/** One margin pool (subaccount): its buffer and what it holds now. */
export interface FundingExposure {
  bufferUsd: number;
  positions: { symbol: string; side: Side; notionalUsd: number }[];
}

/**
 * Realized funding comes from settled hourly payments (> 0 received, < 0
 * paid). The projection is forward-looking: each *current* position at its
 * market's newest hourly rate and current notional (mark stands in for
 * index). Runway is per subaccount, because isolated margin can't rescue
 * a cross account that is bleeding funding.
 */
export function summarizeFunding(payments: FundingPayment[], now: number, exposures: FundingExposure[]): FundingSummary {
  const byMarket = new Map<string, { last24hUsd: number; last7dUsd: number }>();
  let last24hUsd = 0;
  let last7dUsd = 0;
  const latestRate = new Map<string, { at: number; ratePct: number }>();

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
    const prev = latestRate.get(p.symbol);
    if (age <= RATE_MAX_AGE && (!prev || p.timestamp > prev.at)) {
      latestRate.set(p.symbol, { at: p.timestamp, ratePct: p.ratePctHourly });
    }
  }

  let projectedDailyUsd = 0;
  let daysToEatBuffer: number | null = null;
  for (const ex of exposures) {
    let daily = 0;
    for (const pos of ex.positions) {
      const rate = latestRate.get(pos.symbol);
      if (!rate) continue; // unknown rate: don't guess
      // Positive rate: longs pay shorts.
      daily += (pos.side === "long" ? -1 : 1) * pos.notionalUsd * (rate.ratePct / 100) * 24;
    }
    projectedDailyUsd += daily;
    if (daily < 0 && ex.bufferUsd > 0) {
      const days = ex.bufferUsd / -daily;
      daysToEatBuffer = daysToEatBuffer === null ? days : Math.min(daysToEatBuffer, days);
    }
  }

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
