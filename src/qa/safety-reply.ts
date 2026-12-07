import type { AlertLevel, SafetyPlan } from "../core/types.js";

const percentage = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
const wholeUsd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const wholePercent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 0 });

export function needsSafetyAction(level: AlertLevel): boolean {
  return level === "warning" || level === "danger" || level === "critical";
}

export function formatDailyMove(value: number, short = false): string {
  return `${value.toFixed(1).replace("-", "−")}× ${short ? "daily move" : "a typical day's move"}`;
}

export function isAtSafetyTarget(plan: SafetyPlan): boolean {
  return plan.addCollateralUsd === 0 && plan.reduceFraction === 0;
}

function collateralInstruction(plan: SafetyPlan): string {
  const account = plan.subaccountIndex !== undefined && plan.subaccountIndex > 0
    ? ` to isolated account ${plan.subaccountIndex}` : "";
  return `Add ~${wholeUsd.format(plan.addCollateralUsd)} USDC${account}`;
}

export function formatSafetyPlanLine(plan: SafetyPlan): string {
  const target = plan.targetLevel.toUpperCase();
  if (isAtSafetyTarget(plan)) return `${plan.symbol} is already at ${target} or better.`;
  const close = plan.reduceFraction === null
    ? "close the position"
    : `close ${percentage.format(plan.reduceFraction)} of ${plan.symbol} (before fees)`;
  return `${collateralInstruction(plan)}, or ${close}.`;
}

export function formatSafetyAction(plan: SafetyPlan): string {
  if (isAtSafetyTarget(plan)) return formatSafetyPlanLine(plan);
  const deposit = collateralInstruction(plan);
  const distance = plan.currentDistancePct < 0
    ? "past liquidation"
    : `${percentage.format(plan.currentDistancePct)} from liquidation`;
  const close = plan.reduceFraction === null
    ? "close the position"
    : `close ${wholePercent.format(plan.reduceFraction)} to get back to ${plan.targetLevel.toUpperCase()}`;
  return `${plan.symbol} is ${distance}. ${deposit} or ${close}.`;
}
