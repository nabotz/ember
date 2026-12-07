import type { SafetyPlan } from "../core/types.js";

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const percentage = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });

export function isAtSafetyTarget(plan: SafetyPlan): boolean {
  return plan.addCollateralUsd === 0 && plan.reduceFraction === 0;
}

export function formatSafetyPlanLine(plan: SafetyPlan): string {
  const target = plan.targetLevel.toUpperCase();
  if (isAtSafetyTarget(plan)) return `${plan.symbol} is already at ${target} or better.`;
  const close = plan.reduceFraction === null
    ? "close the position"
    : `close ${percentage.format(plan.reduceFraction)} of ${plan.symbol} (before fees)`;
  return `Add ${usd.format(plan.addCollateralUsd)} USDC, or ${close}.`;
}
