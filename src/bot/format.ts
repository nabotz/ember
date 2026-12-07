import type {
  AccountRisk,
  AlertEvent,
  AlertLevel,
  FundingSummary,
  LiquidationEvent,
  PositionRisk,
  WhatIfResult,
} from "../core/types.js";
import { shortAuthority, type WalletSelection } from "../qa/wallets.js";
import type { RadarEntry } from "../radar/radar.js";

const levelEmoji: Record<AlertLevel, string> = {
  ok: "🟢",
  watch: "🔵",
  warning: "🟡",
  danger: "🟠",
  critical: "🔴",
};

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const radarUsd = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: 0, maximumFractionDigits: 2,
});
const lowPrice = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6,
});
const size = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 6 });
const days = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 });
const shockPct = new Intl.NumberFormat("en-US", {
  style: "percent", signDisplay: "exceptZero", maximumFractionDigits: 2,
});

export function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function price(value: number): string {
  if (value > 0 && value < 0.000001) return `$${value.toPrecision(3)}`;
  return (Math.abs(value) < 1 ? lowPrice : usd).format(value);
}

function levelName(level: AlertLevel): string {
  return level === "ok" ? "OK" : level.charAt(0).toUpperCase() + level.slice(1);
}

function displayLabel(label: string): string {
  const normalized = label.replace(/\s+/gu, " ").trim();
  const characters = Array.from(normalized);
  const compact = characters.length > 30 ? `${characters.slice(0, 29).join("")}…` : normalized;
  return escapeHtml(compact);
}

export function formatWallet(wallet: Pick<WalletSelection, "authority" | "label">): string {
  const ref = `<code>${escapeHtml(shortAuthority(wallet.authority))}</code>`;
  const label = wallet.label && displayLabel(wallet.label);
  return label ? `${label} · ${ref}` : ref;
}

function distance(position: PositionRisk, signed = true): string {
  if (position.distancePct === null) return "Liquidation distance unavailable";
  if (position.distancePct < 0) return "Past liquidation threshold";

  const magnitude = (position.distancePct * 100).toFixed(1);
  const sign = !signed || magnitude === "0.0" ? "" : position.side === "long" ? "−" : "+";
  const sigma = position.distanceSigma === null ? "" : ` (${position.distanceSigma.toFixed(1)}σ)`;
  return `${sign}${magnitude}% to liq${sigma}`;
}

function positionLines(position: PositionRisk): string[] {
  const side = position.side === "long" ? "Long" : "Short";
  const account = position.subaccountIndex === 0 ? "Cross" : `Isolated ${position.subaccountIndex}`;
  const liquidation = position.liquidationPrice === null ? "—" : price(position.liquidationPrice);
  return [
    `${levelEmoji[position.level]} <b>${side} ${size.format(position.size)} ${escapeHtml(position.symbol)}</b> · ${account}`,
    `Mark ${price(position.markPrice)} · Liq ${liquidation}`,
    distance(position),
  ];
}

export function formatRiskCard(risk: AccountRisk, label?: string): string {
  const lines = [
    `${levelEmoji[risk.level]} <b>${levelName(risk.level)}</b> · ${formatWallet({ authority: risk.authority, label })}`,
    `Equity ${usd.format(risk.equityUsd)} · Buffer ${usd.format(risk.bufferUsd)}`,
  ];
  if (!risk.positions.length) lines.push("No open positions.");
  lines.push(...risk.positions.slice(0, 3).flatMap(positionLines));
  const hidden = risk.positions.length - 3;
  if (hidden > 0) lines.push(`… and ${hidden} more ${hidden === 1 ? "position" : "positions"}.`);
  return lines.join("\n");
}

export function formatCompactRisk(risk: AccountRisk, label?: string): string {
  return `${levelEmoji[risk.level]} ${formatWallet({ authority: risk.authority, label })} · ${levelName(risk.level)}`;
}

export function formatRadar(entries: readonly RadarEntry[], now = Date.now()): string {
  const oldest = Math.min(...entries.map(({ at }) => at ?? Infinity));
  const age = Number.isFinite(oldest)
    ? `Data ${Math.max(0, Math.floor((now - oldest) / 1_000))}s old` : "Data age unavailable";
  const rows = entries.map(({ authority, level, closest, equityUsd }) =>
    `${levelEmoji[level]} ${formatWallet({ authority })} · ${escapeHtml(closest.symbol)} ${closest.side} · ${distance(closest, false)} · ${radarUsd.format(equityUsd)} equity`,
  );
  return ["<b>Closest to liquidation on Phoenix right now</b>", age, "",
    ...(rows.length ? rows : ["No wallets with a known liquidation distance right now."]),
    "", "Public on-chain data · Read-only.",
  ].join("\n");
}

const alertTitles: Record<AlertEvent["kind"], string> = {
  level_up: "Risk increased",
  level_down: "Risk eased",
  liquidated: "Liquidation detected",
};

export function formatAlert(event: AlertEvent, label?: string): string {
  return [
    `${levelEmoji[event.level]} <b>${alertTitles[event.kind]}</b>`,
    formatWallet({ authority: event.authority, label }),
    `${levelName(event.previousLevel)} → ${levelName(event.level)}`,
    ...(event.position ? positionLines(event.position) : [`Margin buffer ${usd.format(event.risk.bufferUsd)}`]),
  ].join("\n");
}

function fundingAmount(amount: number): string {
  if (amount === 0) return "$0.00 net";
  return `${usd.format(Math.abs(amount))} ${amount < 0 ? "paid" : "received"}`;
}

export function formatFunding(summary: FundingSummary): string {
  const lines = [
    "<b>Funding</b>",
    `Net 24h · ${fundingAmount(summary.last24hUsd)}`,
    `Net 7d · ${fundingAmount(summary.last7dUsd)}`,
    `Projected per day · ${fundingAmount(summary.projectedDailyUsd)}`,
  ];
  if (summary.daysToEatBuffer !== null) {
    lines.push(`At this rate, funding alone eats your margin buffer in ~${days.format(summary.daysToEatBuffer)} days.`);
  }
  for (const market of summary.byMarket.slice(0, 4)) {
    lines.push(`<b>${escapeHtml(market.symbol)}</b> · ${fundingAmount(market.last24hUsd)} (24h) / ${fundingAmount(market.last7dUsd)} (7d)`);
  }
  const hidden = summary.byMarket.length - 4;
  if (hidden > 0) lines.push(`… and ${hidden} more ${hidden === 1 ? "market" : "markets"}.`);
  return lines.join("\n");
}

export function formatWhatIf(result: WhatIfResult): string {
  const changes = result.shocks.map(({ symbol, pct }) =>
    `${escapeHtml(symbol)} ${shockPct.format(pct).replace("-", "−")}`,
  );
  return [
    `<b>What if</b> · ${changes.join(" · ")}`,
    `Risk ${levelEmoji[result.before.level]} ${levelName(result.before.level)} → ${levelEmoji[result.after.level]} ${levelName(result.after.level)}`,
    `Margin buffer ${usd.format(result.before.bufferUsd)} → ${usd.format(result.after.bufferUsd)}`,
    result.liquidated.length
      ? `Would cross liquidation thresholds for <b>${result.liquidated.map(escapeHtml).join(", ")}</b>.`
      : "No positions would cross liquidation thresholds.",
  ].join("\n");
}

export function formatLiquidations(events: LiquidationEvent[]): string {
  if (!events.length) return "Phoenix returned no liquidation history for this wallet.";
  const recent = events.toSorted((left, right) => right.timestamp - left.timestamp).slice(0, 5);
  const lines = recent.map(({ timestamp, symbol, kind, role, signature }) => {
    const date = new Date(timestamp).toISOString().slice(0, 10);
    const details = [kind, role].map((item) => escapeHtml(item.replaceAll("_", " "))).join(" · ");
    return `• ${date} UTC · <b>${escapeHtml(symbol)}</b>\n  ${details} · <code>${escapeHtml(shortAuthority(signature))}</code>`;
  });
  const hidden = events.length - recent.length;
  return ["<b>Latest liquidation events</b>", ...lines,
    ...(hidden > 0 ? [`… and ${hidden} earlier ${hidden === 1 ? "event" : "events"}.`] : []),
  ].join("\n");
}
