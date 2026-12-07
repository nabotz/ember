import type { AccountRisk, FundingSummary, RiskAnalysis, WhatIfResult } from "../core/types.js";
import { formatDailyMove, formatSafetyAction, formatSafetyPlanLine, isAtSafetyTarget, needsSafetyAction } from "./safety-reply.js";
import { priceShockInput, tools, type ToolContext } from "./tools.js";
import { shortAuthority } from "./wallets.js";

type FundingPeriod = "24h" | "7d" | "both";

export type Intent =
  | { kind: "shock"; symbol: string; pct: number }
  | { kind: "funding"; period: FundingPeriod }
  | { kind: "risk" | "safety" | "stress" | "liquidations" | "wallets" | "help" };

const shockQuestion = /\b(?:what\s+if|if|kalau|jika)\s+\$?(?<symbol>[a-z0-9][a-z0-9._-]*)\s+(?:(?<direction>goes\s+down|goes\s+up|falls?|drops?|dumps?|slides?|dips?|pumps?|rises?|gains?|rall(?:y|ies)|climbs?|turun|naik|anjlok)\s+(?:by\s+)?)?(?<percent>[+−-]?(?:\d+(?:[.,]\d+)?|[.,]\d+))\s*(?:%|percent\b|persen\b)/iu;
const downward = /^(?:goes\s+down|falls?|drops?|dumps?|slides?|dips?|turun|anjlok)$/iu;

export function routeIntent(text: string): Intent {
  if (/\b(?:stress|how\s+much\s+should\s+i\s+add|how\s+do\s+i\s+get\s+safe|what\s+if\s+everything\s+(?:drops?|falls?)|berapa\s+(?:saya\s+)?harus\s+tambah|biar\s+aman|kalau\s+semua\s+turun)\b/iu.test(text)) {
    return { kind: "stress" };
  }
  const shock = shockQuestion.exec(text)?.groups;
  if (shock?.symbol && shock.percent) {
    const fraction = Number(shock.percent.replace("−", "-").replace(",", ".")) / 100;
    const pct = shock.direction
      ? Math.abs(fraction) * (downward.test(shock.direction) ? -1 : 1)
      : fraction;
    return { kind: "shock", symbol: shock.symbol.toUpperCase(), pct };
  }

  if (/\b(?:liquidation\s+history|past\s+liquidations|previous\s+liquidations|riwayat\s+likuidasi)\b/iu.test(text)) {
    return { kind: "liquidations" };
  }
  if (/\bfunding\b/iu.test(text)) {
    if (/\b(?:week|weekly|7\s*(?:days?|d)|minggu)\b/iu.test(text)) return { kind: "funding", period: "7d" };
    if (/\b(?:today|24\s*(?:hours?|h|jam)|hari\s+ini)\b/iu.test(text)) return { kind: "funding", period: "24h" };
    return { kind: "funding", period: "both" };
  }
  if (/\b(?:am\s+i\s+safe|safe\s+right\s+now|is\s+my\s+account\s+safe|aman\s+(?:ga|gak|nggak|tidak|kah)|amankah)\b/iu.test(text)) {
    return { kind: "safety" };
  }
  if (/\b(?:risk|riskiest|risiko|resiko|rawan|danger|closest\s+to\s+liquidation|dekat\s+likuidasi)\b/iu.test(text)) {
    return { kind: "risk" };
  }
  if (/\b(?:watched\s+wallets|list\s+(?:my\s+)?wallets|wallet\s+yang\s+dipantau|daftar\s+wallet)\b/iu.test(text)) {
    return { kind: "wallets" };
  }
  return { kind: "help" };
}

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const shockPct = new Intl.NumberFormat("en-US", {
  style: "percent", signDisplay: "exceptZero", maximumFractionDigits: 2,
});

function describeRisk(risk: AccountRisk): string {
  const account = `Account risk is ${risk.level.toUpperCase()}. The margin buffer is ${money.format(risk.bufferUsd)}.`;
  const position = risk.positions[0];
  if (!position) return `${account}\nThere are no open positions.`;

  const subject = `Most at risk is the ${position.symbol} ${position.side}.`;
  if (position.distancePct === null) return `${subject} The liquidation distance is unavailable.\n${account}`;
  if (position.distancePct < 0) return `${subject} It is past its liquidation threshold.\n${account}`;

  const move = position.side === "long" ? "fall" : "rise";
  return `${subject} The mark would have to ${move} ${(position.distancePct * 100).toFixed(1)}% to reach liquidation.\n${account}`;
}

async function answerSafety(ctx: ToolContext): Promise<string> {
  const risk = await tools.get_account_risk.run(ctx, {});
  const buffer = `Buffer ${money.format(risk.bufferUsd)}.`;
  const level = risk.level.toUpperCase();
  const position = risk.positions[0];
  if (!position) return `${level}: No open positions. ${buffer}`;
  const { symbol, side, distancePct, distanceSigma } = position;
  let status = "has no liquidation distance available";
  if (distancePct !== null) {
    if (distancePct < 0) status = "is past liquidation";
    else {
      const typical = distanceSigma === null ? "" : ` (${formatDailyMove(distanceSigma)})`;
      status = `is ${(distancePct * 100).toFixed(1)}% from liquidation${typical}`;
    }
  }
  const summary = `${level}: ${symbol} ${side} ${status}. ${buffer}`;
  if (!needsSafetyAction(risk.level)) return summary;
  const analysis = await tools.analyze_risk.run(ctx, { wallet: risk.authority }).catch(() => null);
  return analysis?.safety ? `${summary}\n${formatSafetyAction(analysis.safety)}` : summary;
}

function fundingLine(period: string, amount: number): string {
  if (amount === 0) return `${period}, there was no net funding.`;
  return `${period}, you ${amount < 0 ? "paid" : "received"} ${money.format(Math.abs(amount))} in net funding.`;
}

function describeFunding(summary: FundingSummary, period: FundingPeriod): string {
  const lines: string[] = [];
  if (period !== "7d") lines.push(fundingLine("Over the last 24 hours", summary.last24hUsd));
  if (period !== "24h") lines.push(fundingLine("Over the last 7 days", summary.last7dUsd));
  return lines.join("\n");
}

function describeShock(result: WhatIfResult): string {
  const shock = result.shocks[0];
  const scenario = shock
    ? `${shock.symbol} ${shockPct.format(shock.pct).replace("-", "−")}`
    : "Price shock";
  const outcome = result.liquidated.length
    ? `${[...new Set(result.liquidated)].join(", ")} would be liquidated.`
    : "No positions would cross liquidation thresholds.";
  return `${scenario} would move risk from ${result.before.level.toUpperCase()} to ${result.after.level.toUpperCase()}.\n${outcome}\nProjected margin buffer is ${money.format(result.after.bufferUsd)}.`;
}

function describeStress({ stress, safety }: RiskAnalysis): string {
  if (!stress.length) return "No open positions.";
  const plan = safety
    ? `${isAtSafetyTarget(safety) ? "" : `Target ${safety.targetLevel.toUpperCase()} for ${safety.symbol}. `}${formatSafetyPlanLine(safety)}`
    : "Safety plan unavailable.";
  const scenario = stress[1];
  if (!scenario) return plan;
  const liquidated = scenario.liquidated.slice(0, 3).join(", ");
  const remaining = scenario.liquidated.length - 3;
  const liq = liquidated ? ` · liq ${liquidated}${remaining > 0 ? ` +${remaining}` : ""}` : "";
  return `${plan}\n2× a typical day's move against every position · ${scenario.level.toUpperCase()} · buffer ${money.format(scenario.bufferUsd)}${liq}`;
}

export async function answerKeyword(ctx: ToolContext, text: string): Promise<string> {
  const intent = routeIntent(text);
  switch (intent.kind) {
    case "shock": {
      const input = priceShockInput.safeParse({ symbol: intent.symbol, pct: intent.pct });
      if (!input.success) return "Enter a valid market symbol and a price move of −100% or higher.";
      return describeShock(await tools.simulate_price_shock.run(ctx, input.data));
    }
    case "funding":
      return describeFunding(await tools.get_funding_summary.run(ctx, {}), intent.period);
    case "stress":
      return describeStress(await tools.analyze_risk.run(ctx, {}));
    case "risk":
      return describeRisk(await tools.get_account_risk.run(ctx, {}));
    case "safety":
      return answerSafety(ctx);
    case "liquidations": {
      const history = await tools.get_liquidation_history.run(ctx, {});
      if (!history.length) return "Phoenix returned no liquidation history for this wallet.";
      const recent = history.toSorted((left, right) => right.timestamp - left.timestamp).slice(0, 5);
      const lines = recent.map(({ symbol, kind, timestamp }) =>
        `• ${new Date(timestamp).toISOString().slice(0, 10)} UTC · ${symbol} · ${kind.replaceAll("_", " ")}`,
      );
      return `Latest liquidation events\n${lines.join("\n")}`;
    }
    case "wallets": {
      const wallets = await tools.list_watched_wallets.run(ctx, {});
      if (!wallets.length) return "You're not watching any wallets yet. Use /watch <address> or try /demo.";
      return ["Watched wallets", ...wallets.slice(0, 10).map(({ label, authority }) =>
        `• ${label ? `${label.slice(0, 32)} · ` : ""}${shortAuthority(authority)}`),
        ...(wallets.length > 10 ? ["Use /wallets to see all your watches."] : [])].join("\n");
    }
    case "help":
      return [
        "Try asking one of these questions:",
        "• Which position is most at risk?",
        "• How much funding did I pay this week?",
        "• What if SOL drops 10%?",
        "• How much should I add?",
        "• Am I safe?",
        "• Liquidation history",
      ].join("\n");
  }
}
