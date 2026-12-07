// Alert state machine for one (chat, wallet) pair. Pure: no I/O, no clock.
//
// - Escalation alerts fire immediately, one per new worst level.
// - Recovery alerts need `confirmations` consecutive lower readings, so a
//   price wobbling on a threshold doesn't spam, and only fire when coming
//   down from warning or worse.
// - A new entry in liquidation history fires a "liquidated" alert.
import type { AccountRisk, AlertEvent, AlertLevel, LiquidationEvent } from "../core/types.js";
import { levelRank } from "../risk/engine.js";

export interface AlertState {
  level: AlertLevel;
  /** Consecutive readings below `level`. */
  lowerStreak: number;
  /** Newest liquidation seen, unix ms (0 = none). */
  lastLiquidationAt: number;
  /** Watch.createdAt this state belongs to; a new watch resets the state. */
  watchCreatedAt: number;
}

export interface StepInput {
  prev: AlertState | undefined;
  watchCreatedAt: number;
  risk: AccountRisk;
  liquidations?: LiquidationEvent[];
  confirmations?: number;
}

export interface StepOutput {
  state: AlertState;
  events: AlertEvent[];
}

const RECOVERY_FROM = levelRank("warning");

export function stepAlert({ prev, watchCreatedAt, risk, liquidations, confirmations = 2 }: StepInput): StepOutput {
  const newestLiq = Math.max(0, ...(liquidations ?? []).map((l) => l.timestamp));

  if (!prev || prev.watchCreatedAt !== watchCreatedAt) {
    // First reading: the user just saw the risk card, so stay quiet.
    return {
      state: { level: risk.level, lowerStreak: 0, lastLiquidationAt: newestLiq, watchCreatedAt },
      events: [],
    };
  }

  const events: AlertEvent[] = [];
  const base = { authority: risk.authority, at: risk.at, risk, position: risk.positions[0] };
  let { level, lowerStreak } = prev;

  if (levelRank(risk.level) > levelRank(level)) {
    events.push({ ...base, kind: "level_up", level: risk.level, previousLevel: level });
    level = risk.level;
    lowerStreak = 0;
  } else if (levelRank(risk.level) < levelRank(level)) {
    lowerStreak += 1;
    if (lowerStreak >= confirmations) {
      if (levelRank(level) >= RECOVERY_FROM) {
        events.push({ ...base, kind: "level_down", level: risk.level, previousLevel: level });
      }
      level = risk.level;
      lowerStreak = 0;
    }
  } else {
    lowerStreak = 0;
  }

  let lastLiquidationAt = prev.lastLiquidationAt;
  if (liquidations && newestLiq > lastLiquidationAt) {
    const liq = liquidations.find((l) => l.timestamp === newestLiq)!;
    const position = risk.positions.find((p) => p.symbol === liq.symbol) ?? base.position;
    events.push({ ...base, position, kind: "liquidated", level: "critical", previousLevel: level });
    lastLiquidationAt = newestLiq;
  }

  return { state: { level, lowerStreak, lastLiquidationAt, watchCreatedAt }, events };
}
