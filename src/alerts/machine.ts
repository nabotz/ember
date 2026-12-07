import type { AccountRisk, AlertEvent, AlertLevel, LiquidationEvent } from "../core/types.js";
import { levelRank } from "../risk/engine.js";

interface LevelState {
  level: AlertLevel;
  lowerStreak: number;
}

export interface AlertState extends LevelState {
  watchCreatedAt: number;
  positions: ReadonlyMap<string, LevelState>;
  /** Undefined until the first successful history fetch. */
  seenLiquidations: ReadonlySet<string> | undefined;
  recovery?: { at: number; from: AlertLevel };
}

export interface StepInput {
  prev: AlertState | undefined;
  watchCreatedAt: number;
  processStartedAt?: number;
  risk: AccountRisk;
  liquidations?: LiquidationEvent[];
  confirmations?: number;
}

export interface StepOutput {
  state: AlertState;
  events: AlertEvent[];
}

const WARNING = levelRank("warning");
const RECOVERY_COOLDOWN_MS = 10 * 60_000;
const LIQUIDATION_ROLES = new Set([
  "liquidatee",
  "backstop_liquidatee",
  "adl_closed_long",
  "adl_closed_short",
  "adl_in_profit",
]);

function updateLevel(prev: LevelState | undefined, level: AlertLevel, confirmations: number): LevelState {
  if (prev && levelRank(level) < levelRank(prev.level) && prev.lowerStreak + 1 < confirmations) {
    return { level: prev.level, lowerStreak: prev.lowerStreak + 1 };
  }
  return { level, lowerStreak: 0 };
}

export function stepAlert({ prev, watchCreatedAt, processStartedAt = watchCreatedAt, risk, liquidations, confirmations = 2 }: StepInput): StepOutput {
  const previous = prev?.watchCreatedAt === watchCreatedAt ? prev : undefined;
  const wallet = updateLevel(previous, risk.level, confirmations);
  const positions = new Map<string, LevelState>();
  const events: AlertEvent[] = [];
  const base = { authority: risk.authority, at: risk.at, risk };

  let recovery = previous?.recovery;
  const coolingDown = recovery && risk.at >= recovery.at && risk.at - recovery.at < RECOVERY_COOLDOWN_MS
    ? levelRank(recovery.from)
    : -1;
  const canEscalate = (level: AlertLevel) => level === "critical" || levelRank(level) > coolingDown;

  let escalation: AlertEvent | undefined;
  let highestPositionRank = -1;
  for (const position of risk.positions) {
    const key = `${position.subaccountIndex}:${position.symbol}`;
    const prior = previous?.positions.get(key);
    const next = updateLevel(prior, position.level, confirmations);
    positions.set(key, next);
    const rank = levelRank(next.level);
    highestPositionRank = Math.max(highestPositionRank, levelRank(position.level));
    // The first reading of a watch stays quiet: the user was just shown the risk card.
    // Later, a newly opened position alerts only if it is already warning or worse.
    const escalated = prior ? rank > levelRank(prior.level) : previous !== undefined && rank >= WARNING;
    if (escalated && canEscalate(next.level) && (!escalation || rank > levelRank(escalation.level))) {
      escalation = { ...base, kind: "level_up", level: next.level, previousLevel: prior?.level ?? "ok", position };
    }
  }

  // A wallet can also escalate from an account tier without a matching open position.
  if (previous && levelRank(wallet.level) > Math.max(levelRank(previous.level), highestPositionRank) && canEscalate(wallet.level)) {
    escalation = { ...base, kind: "level_up", level: wallet.level, previousLevel: previous.level, position: escalation?.position };
  }
  if (escalation) events.push(escalation);

  if (previous && levelRank(previous.level) >= WARNING && levelRank(wallet.level) < levelRank(previous.level)) {
    events.push({ ...base, kind: "level_down", level: wallet.level, previousLevel: previous.level, position: risk.positions[0] });
    recovery = { at: risk.at, from: previous.level };
  }

  let seenLiquidations = previous?.seenLiquidations;
  if (liquidations !== undefined) {
    const seen = new Set(seenLiquidations);
    const cutoff = Math.max(watchCreatedAt, processStartedAt);
    for (const liquidation of liquidations) {
      if (!LIQUIDATION_ROLES.has(liquidation.role)) continue;
      const identity = `${liquidation.signature}:${liquidation.symbol}`;
      if (seen.has(identity)) continue;
      seen.add(identity);
      if (liquidation.timestamp <= cutoff) continue;
      const position = risk.positions.find((p) => p.symbol === liquidation.symbol);
      events.push({ ...base, kind: "liquidated", level: "critical", previousLevel: wallet.level, position });
    }
    seenLiquidations = seen;
  }

  return { state: { ...wallet, watchCreatedAt, positions, seenLiquidations, recovery }, events };
}
