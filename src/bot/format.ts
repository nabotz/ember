import type {
  AccountRisk,
  AlertEvent,
  AlertLevel,
  FundingSummary,
  LiquidationEvent,
  PositionRisk,
  PricePoint,
  WhatIfResult,
} from "../core/types.js";
import { shortAuthority, type WalletSelection } from "../qa/wallets.js";
import type { RadarEntry } from "../radar/radar.js";

const levelDot: Record<AlertLevel, string> = {
  ok: "🟢",
  watch: "🔵",
  warning: "🟡",
  danger: "🟠",
  critical: "🔴",
};
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const priceFormat = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
const regularPrice = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const size = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 6 });
const days = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3 });
const shockPct = new Intl.NumberFormat("en-US", {
  style: "percent", signDisplay: "exceptZero", maximumFractionDigits: 2,
});
const sparkBlocks = "▁▂▃▄▅▆▇█";
export const riskPositionLimit = 3;

type Wallet = Pick<WalletSelection, "authority" | "label">;
type History = Readonly<Record<string, readonly PricePoint[]>>;

export function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function compact(value: string, limit: number): string {
  const normalized = value.replace(/\s+/gu, " ").trim();
  const characters = Array.from(normalized);
  return characters.length > limit ? `${characters.slice(0, limit - 1).join("")}…` : normalized;
}

function displaySymbol(symbol: string): string {
  return escapeHtml(compact(symbol, 18));
}

function markPrice(price: number): string {
  if (price > 0 && price < 0.000001) return price.toPrecision(3);
  return (Math.abs(price) >= 1 ? regularPrice : priceFormat).format(price);
}

function levelLine(level: AlertLevel): string {
  return `${levelDot[level]} <b>${level.toUpperCase()}</b>`;
}

export function formatPanel(title: string, lines: readonly string[], footer = "Phoenix · Read-only"): string {
  return [`<b>Ember</b> · ${escapeHtml(title)}`, "", ...lines, "", `<i>${footer}</i>`].join("\n");
}

function walletTitle(wallet: Wallet): string {
  return (wallet.label && compact(wallet.label, 30)) || shortAuthority(wallet.authority);
}

export function formatWallet(wallet: Wallet): string {
  const ref = `<code>${escapeHtml(shortAuthority(wallet.authority))}</code>`;
  const label = wallet.label && compact(wallet.label, 30);
  return label ? `${escapeHtml(label)} · ${ref}` : ref;
}

function signedFixed(value: number): string {
  return value.toFixed(1).replace("-", "−");
}

function distance(position?: PositionRisk): string {
  if (!position) return "—";
  const { distancePct, distanceSigma } = position;
  const pct = distancePct === null ? "" : `${signedFixed(distancePct * 100)}%`;
  const sigma = distanceSigma === null ? "" : `${signedFixed(distanceSigma)}σ`;
  return [pct, sigma].filter(Boolean).join(" · ") || "—";
}

function distanceBar({ distancePct, distanceSigma }: PositionRisk): string {
  const ratio = distancePct === null ? (distanceSigma ?? 0) / 4 : distancePct / 0.2;
  const filled = Math.round(Math.min(1, Math.max(0, ratio)) * 10);
  return "▮".repeat(filled) + "▯".repeat(10 - filled);
}

function sparkline(history: readonly PricePoint[]): string {
  const prices = history.map(({ price }) => price).filter(Number.isFinite);
  const length = Math.min(12, prices.length);
  if (length < 2) return length === 1 ? "▄" : "";
  const sample = Array.from({ length }, (_, index) =>
    prices[Math.round(index * (prices.length - 1) / (length - 1))]!,
  );
  const low = Math.min(...sample);
  const span = Math.max(...sample) - low;
  return sample.map((price) => span > 0 ? sparkBlocks[Math.round((price - low) / span * 7)] : "▄").join("");
}

function positionLines(position: PositionRisk, history: readonly PricePoint[] = []): string[] {
  const { symbol, side, subaccountIndex, markPrice: mark, liquidationPrice } = position;
  const account = subaccountIndex > 0 ? ` · isolated ${subaccountIndex}` : "";
  const liq = liquidationPrice === null ? "—" : markPrice(liquidationPrice);
  const chart = sparkline(history);
  return [
    `<b>${displaySymbol(symbol)}</b> ${side} <code>${size.format(position.size)}</code>${account}`,
    `Mark <code>${markPrice(mark)}</code>${chart ? ` <code>${chart}</code>` : ""} · Liq <code>${liq}</code>`,
    `<code>${distanceBar(position)}</code> · <code>${distance(position)}</code>`,
  ];
}

export function formatRiskCard(risk: AccountRisk, label?: string, history: History = {}, note?: string): string {
  const lines = [
    levelLine(risk.level),
    `Equity <code>${usd.format(risk.equityUsd)}</code> · Buffer <code>${usd.format(risk.bufferUsd)}</code>`,
  ];
  lines.push(risk.positions.length === 0 ? "No open positions." : "");
  for (const position of risk.positions.slice(0, riskPositionLimit)) {
    const path = Object.hasOwn(history, position.symbol) ? history[position.symbol] : undefined;
    lines.push(...positionLines(position, path));
  }
  const hidden = risk.positions.length - riskPositionLimit;
  if (hidden > 0) lines.push(`+${hidden} more ${hidden === 1 ? "position" : "positions"}`);
  if (note) lines.push(note);
  return formatPanel(walletTitle({ authority: risk.authority, label }), lines);
}

const alertTitles: Record<AlertEvent["kind"], string> = {
  level_up: "Risk increased",
  level_down: "Risk eased",
  liquidated: "Liquidation detected",
};

export function formatRiskCaption(risk: AccountRisk, label?: string, note?: string, alert?: AlertEvent): string {
  const position = risk.positions[0];
  return formatPanel(walletTitle({ authority: risk.authority, label }), [
    levelLine(alert?.level ?? risk.level),
    ...(alert ? [alertTitles[alert.kind]] : []),
    position ? `${displaySymbol(position.symbol)} liq distance <code>${distance(position)}</code>` : "No open positions.",
    `Buffer <code>${usd.format(risk.bufferUsd)}</code>`,
    ...(note ? [note] : []),
  ]);
}

export function formatCompactRisk(risk: AccountRisk, label?: string): string {
  return `${formatWallet({ authority: risk.authority, label })} · ${levelLine(risk.level)}`;
}

export function formatRadar(entries: readonly RadarEntry[], now = Date.now()): string {
  const oldest = Math.min(...entries.map(({ at }) => at ?? Infinity));
  const age = Number.isFinite(oldest) ? ` · ${Math.max(0, Math.floor((now - oldest) / 1_000))}s old` : "";
  const rows = entries.slice(0, 5).flatMap(({ authority, level, closest, equityUsd }, index) => [
    `${index + 1}. ${formatWallet({ authority })} · ${levelLine(level)}`,
    `${displaySymbol(closest.symbol)} ${closest.side} · <code>${distance(closest)}</code> · Eq <code>${usd.format(equityUsd)}</code>`,
  ]);
  return formatPanel("Radar", rows.length ? rows : ["No wallets with a known liquidation distance."], `Phoenix · Read-only${age}`);
}

export function formatAlert(event: AlertEvent, label?: string): string {
  return formatPanel(walletTitle({ authority: event.authority, label }), [
    `<b>${alertTitles[event.kind]}</b>`,
    `${event.previousLevel.toUpperCase()} → ${levelLine(event.level)}`,
    ...(event.position ? positionLines(event.position) : []),
    `Buffer <code>${usd.format(event.risk.bufferUsd)}</code>`,
  ]);
}

function fundingAmount(amount: number): string {
  const value = `<code>${usd.format(Math.abs(amount))}</code>`;
  return `${value} ${amount === 0 ? "net" : amount < 0 ? "paid" : "received"}`;
}

export function formatFunding(wallet: Wallet, summary: FundingSummary): string {
  const lines = [
    "<b>Funding</b>",
    `Net 24h · ${fundingAmount(summary.last24hUsd)}`,
    `Net 7d · ${fundingAmount(summary.last7dUsd)}`,
    `Projected / day · ${fundingAmount(summary.projectedDailyUsd)}`,
  ];
  if (summary.daysToEatBuffer !== null) {
    lines.push(`Buffer lasts ~<code>${days.format(summary.daysToEatBuffer)}</code> days at this rate`);
  }
  if (summary.byMarket.length) lines.push("", "<b>Market · 24h / 7d</b>");
  for (const market of summary.byMarket.slice(0, 4)) {
    lines.push(`${displaySymbol(market.symbol)} · ${fundingAmount(market.last24hUsd)} / ${fundingAmount(market.last7dUsd)}`);
  }
  const hidden = summary.byMarket.length - 4;
  if (hidden > 0) lines.push(`+${hidden} more ${hidden === 1 ? "market" : "markets"}`);
  return formatPanel(walletTitle(wallet), lines);
}

export function formatWhatIfMenu(wallet: Wallet, position?: PositionRisk): string {
  return formatPanel(walletTitle(wallet), [
    "<b>What-if</b>",
    position ? `${displaySymbol(position.symbol)} ${position.side} · Select a price move.` : "No open positions to simulate.",
  ]);
}

export function formatWhatIf(result: WhatIfResult, label?: string): string {
  const { before, after, shocks, liquidated } = result;
  const changes = shocks.slice(0, 3).map(({ symbol, pct }) =>
    `${displaySymbol(symbol)} <code>${shockPct.format(pct).replace("-", "−")}</code>`,
  );
  const distances = shocks.slice(0, 3).map(({ symbol }) => {
    const previous = before.positions.find((position) => position.symbol === symbol);
    const next = after.positions.find((position) =>
      position.symbol === symbol && (previous === undefined || position.subaccountIndex === previous.subaccountIndex),
    );
    return `${displaySymbol(symbol)} liq distance <code>${distance(previous)}</code> → <code>${distance(next)}</code>`;
  });
  return formatPanel(walletTitle({ authority: before.authority, label }), [
    `<b>What-if</b> · ${changes.join(" · ")}`,
    `Risk ${before.level.toUpperCase()} → ${levelLine(after.level)}`,
    `Buffer <code>${usd.format(before.bufferUsd)}</code> → <code>${usd.format(after.bufferUsd)}</code>`,
    ...distances,
    liquidated.length
      ? `Crosses liquidation threshold · ${liquidated.slice(0, 3).map(displaySymbol).join(", ")}${liquidated.length > 3 ? ` +${liquidated.length - 3}` : ""}`
      : "No liquidation thresholds crossed.",
  ], "Simulated · Read-only");
}

export function formatLiquidations(wallet: Wallet, events: LiquidationEvent[]): string {
  const recent = events.toSorted((left, right) => right.timestamp - left.timestamp).slice(0, 5);
  const lines = recent.map(({ timestamp, symbol, kind, role, signature }) => {
    const date = new Date(timestamp).toISOString().slice(0, 10);
    const details = [kind, role].map((item) => escapeHtml(item.replaceAll("_", " "))).join(" · ");
    return `${date} UTC · <b>${displaySymbol(symbol)}</b>\n${details} · <code>${escapeHtml(shortAuthority(signature))}</code>`;
  });
  const hidden = events.length - recent.length;
  return formatPanel(walletTitle(wallet), [
    "<b>Liquidations</b>",
    ...(lines.length ? lines : ["No liquidation history."]),
    ...(hidden > 0 ? [`+${hidden} earlier ${hidden === 1 ? "event" : "events"}`] : []),
  ]);
}
