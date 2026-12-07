import type {
  AccountRisk,
  AlertEvent,
  AlertLevel,
  Digest,
  FundingSummary,
  LiquidationEvent,
  MarketFunding,
  PositionRisk,
  PricePoint,
  RiskAnalysis,
  StressRow,
  WhatIfResult,
} from "../core/types.js";
import { formatDailyMove, formatSafetyPlanLine, isAtSafetyTarget } from "../qa/safety-reply.js";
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
const wholeUsd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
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

export function formatPanel(title: string, lines: readonly string[], footer?: string): string {
  return [`<b>Ember</b> · ${escapeHtml(title)}`, "", ...lines, ...(footer ? ["", `<i>${footer}</i>`] : [])].join("\n");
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

function distance(position?: PositionRisk, short = false): string {
  if (!position) return "—";
  const { distancePct, distanceSigma } = position;
  const pct = distancePct === null ? "" : `${signedFixed(distancePct * 100)}%`;
  const sigma = distanceSigma === null ? "" : formatDailyMove(distanceSigma, short);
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
  const stopLoss = position.hasStopLoss === false ? " · no stop-loss" : "";
  return [
    `<b>${displaySymbol(symbol)}</b> ${side} <code>${size.format(position.size)}</code>${account}${stopLoss}`,
    `Mark <code>${markPrice(mark)}</code>${chart ? ` <code>${chart}</code>` : ""} · Liq <code>${liq}</code>`,
    `<code>${distanceBar(position)}</code> · <code>${distance(position, true)}</code>`,
  ];
}

export function mutedUntilText(until = 0, now = Date.now()): string | undefined {
  if (until <= now) return undefined;
  return `Alerts muted until ${new Date(until).toISOString().slice(11, 16)} UTC`;
}

export function formatRiskCard(
  risk: AccountRisk, label?: string, history: History = {}, note?: string, mutedUntil?: number, action?: string,
): string {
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
  if (action) lines.push("", escapeHtml(action));
  if (note) lines.push(note);
  return formatPanel(walletTitle({ authority: risk.authority, label }), lines, mutedUntilText(mutedUntil));
}

const alertTitles: Record<AlertEvent["kind"], string> = {
  level_up: "Risk increased",
  level_down: "Risk eased",
  liquidated: "Liquidation detected",
};

export function formatRiskCaption(
  risk: AccountRisk, label?: string, note?: string, alert?: AlertEvent, mutedUntil?: number, action?: string,
): string {
  const position = risk.positions[0];
  return formatPanel(walletTitle({ authority: risk.authority, label }), [
    levelLine(alert?.level ?? risk.level),
    ...(alert ? [alertTitles[alert.kind]] : []),
    position ? `${displaySymbol(position.symbol)} liq distance <code>${distance(position)}</code>${position.hasStopLoss === false ? " · no stop-loss" : ""}` : "No open positions.",
    `Buffer <code>${usd.format(risk.bufferUsd)}</code>`,
    ...(action ? ["", escapeHtml(action)] : []),
    ...(note ? [note] : []),
  ], mutedUntilText(mutedUntil));
}

export function formatRiskGlossary(): string {
  return formatPanel("Risk glossary", [
    "<b>Liq:</b> the price where Phoenix liquidates the position.",
    "<b>Distance:</b> how far price must move to get there.",
    "<b>× daily move:</b> that distance compared with the market's typical 24h move.",
    "<b>Buffer:</b> collateral above maintenance margin.",
    "<b>Levels:</b> watch / warning / danger / critical below 4× / 2.5× / 1.5× / 0.75× daily move.",
    "<b>No stop-loss:</b> no stop-loss trigger is attached on Phoenix.",
  ]);
}

export function formatCompactRisk(risk: AccountRisk, label?: string): string {
  return `${formatWallet({ authority: risk.authority, label })} · ${levelLine(risk.level)}`;
}

export function formatWatchRow(wallet: Wallet, risk?: AccountRisk, showDistance = false): string {
  const name = formatWallet(wallet);
  if (!risk) return `${name} · risk unavailable`;
  const closest = risk.positions[0];
  return `${levelDot[risk.level]} ${name}${showDistance
    ? closest ? ` · <code>${distance(closest)}</code>` : " · no positions"
    : ""}`;
}

export function formatRadar(entries: readonly RadarEntry[], now = Date.now()): string {
  const oldest = Math.min(...entries.map(({ at }) => at ?? Infinity));
  const age = Number.isFinite(oldest) ? `Data ${Math.max(0, Math.floor((now - oldest) / 1_000))}s old` : undefined;
  const rows = entries.slice(0, 5).flatMap(({ authority, level, closest, equityUsd }, index) => [
    `${index + 1}. ${formatWallet({ authority })} · ${levelLine(level)}`,
    `${displaySymbol(closest.symbol)} ${closest.side} · <code>${distance(closest)}</code> · Eq <code>${usd.format(equityUsd)}</code>`,
  ]);
  return formatPanel("Radar", rows.length ? rows : ["No wallets with a known liquidation distance."], age);
}

export function formatAlert(event: AlertEvent, label?: string, action?: string): string {
  return formatPanel(walletTitle({ authority: event.authority, label }), [
    `<b>${alertTitles[event.kind]}</b>`,
    `${event.previousLevel.toUpperCase()} → ${levelLine(event.level)}`,
    ...(event.position ? positionLines(event.position) : []),
    `Buffer <code>${usd.format(event.risk.bufferUsd)}</code>`,
    ...(action ? ["", escapeHtml(action)] : []),
  ]);
}

function fundingAmount(amount: number): string {
  const value = `<code>${usd.format(Math.abs(amount))}</code>`;
  return `${value} ${amount === 0 ? "net" : amount < 0 ? "paid" : "received"}`;
}

export function formatDigest(digest: Digest): string {
  const lines = digest.wallets.flatMap(({ authority, label, risk }) => {
    const position = risk.positions[0];
    return [
      `${levelLine(risk.level)} · ${formatWallet({ authority, label })}`,
      position ? `${displaySymbol(position.symbol)} ${position.side} · liq <code>${distance(position)}</code>` : "No open positions.",
      `Equity <code>${usd.format(risk.equityUsd)}</code> · Funding 24h ${fundingAmount(risk.funding.last24hUsd)}`,
    ];
  });
  for (const wallet of digest.failed) lines.push(`${formatWallet(wallet)} · risk unavailable`);
  const date = new Date(digest.at).toISOString().slice(0, 10);
  return formatPanel(`Daily digest · ${date}`, lines.length ? lines : ["No live wallets watched."]);
}

const hourlyRate = new Intl.NumberFormat("en-US", { maximumFractionDigits: 6, signDisplay: "exceptZero" });
const annualRate = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1, signDisplay: "exceptZero" });

export function formatMarketFunding(market: MarketFunding): string {
  const { ratePctHourly: rate, avg24hPctHourly: average, aprPct } = market;
  const payer = rate > 0 ? "Longs pay shorts" : rate < 0 ? "Shorts pay longs" : "No funding payment";
  return formatPanel(`${compact(market.symbol, 18)} funding`, [
    `Current <code>${hourlyRate.format(rate)}%/h</code> · <code>${annualRate.format(aprPct)}% APR</code>`,
    `24h average <code>${hourlyRate.format(average)}%/h</code>`,
    payer,
  ]);
}

export function formatFundingBoard(markets: MarketFunding[]): string {
  const ranked = markets.toSorted((left, right) => right.aprPct - left.aprPct);
  const top = ranked.slice(0, Math.min(5, Math.ceil(ranked.length / 2)));
  const bottom = ranked.slice(Math.max(top.length, ranked.length - 5)).reverse();
  const row = (market: MarketFunding) => {
    const symbol = compact(market.symbol, 10).padEnd(10);
    const rate = `${hourlyRate.format(market.ratePctHourly)}%/h`.padStart(11);
    const apr = `${annualRate.format(market.aprPct)}%`.padStart(8);
    return `<code>${escapeHtml(symbol)} ${rate} ${apr}</code>`;
  };
  return formatPanel("Funding rates", [
    "Hourly rates · Positive means longs pay shorts",
    ...(top.length ? ["<b>Highest APR</b>", ...top.map(row)] : ["No market rates available."]),
    ...(bottom.length ? ["<b>Lowest APR</b>", ...bottom.map(row)] : []),
  ]);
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
    const past = next?.distancePct != null && (next.distancePct < 0 || (next.distancePct === 0 && liquidated.includes(symbol)));
    return `${displaySymbol(symbol)} liq distance <code>${distance(previous)}</code> → ${past ? "past liquidation" : `<code>${distance(next)}</code>`}`;
  });
  const crossed = [...new Set(liquidated)];
  return formatPanel(walletTitle({ authority: before.authority, label }), [
    `<b>What-if</b> · ${changes.join(" · ")}`,
    `Risk ${before.level.toUpperCase()} → ${levelLine(after.level)}`,
    `Buffer <code>${usd.format(before.bufferUsd)}</code> → <code>${usd.format(after.bufferUsd)}</code>`,
    ...distances,
    crossed.length
      ? `${crossed.slice(0, 3).map(displaySymbol).join(", ")}${crossed.length > 3 ? ` and ${crossed.length - 3} more` : ""} would be liquidated.`
      : "No liquidation thresholds crossed.",
  ]);
}

function stressTable(rows: StressRow[], portfolio: boolean, maxSymbols: number): string[] {
  const columns = rows.map((row) => ({
    scenario: compact(portfolio ? (/^Every position ([123]σ) against you$/u.exec(row.label)?.[1] ?? row.label) : row.label, 18),
    amount: usd.format(row.bufferUsd).replace("-", "−"),
  }));
  const labelWidth = Math.max(0, ...columns.map(({ scenario }) => scenario.length));
  const amountWidth = Math.max(0, ...columns.map(({ amount }) => amount.length));
  return rows.map(({ level, liquidated }, index) => {
    const { scenario, amount } = columns[index]!;
    const symbols = [...new Set(liquidated)];
    const hidden = symbols.length - maxSymbols;
    const liq = symbols.length
      ? `  liq ${symbols.slice(0, maxSymbols).map((symbol) => compact(symbol, 10)).join(",")}${hidden > 0 ? ` +${hidden}` : ""}`
      : "";
    const line = `${scenario.padEnd(labelWidth)}  ${level.toUpperCase().padEnd(8)}  ${portfolio ? "buffer " : ""}${amount.padStart(amountWidth)}${liq}`;
    return `${levelDot[level]} <code>${escapeHtml(line)}</code>`;
  });
}

function stressRows(rows: StressRow[], maxSymbols: number): string[] {
  const market = rows.slice(3);
  return [
    ...(rows.length ? ["<b>If everything moves against you</b>", ...stressTable(rows.slice(0, 3), true, maxSymbols)] : []),
    ...(market.length ? ["<b>Market moves</b>", ...stressTable(market, false, maxSymbols)] : []),
  ];
}

export function formatStress(analysis: RiskAnalysis, label?: string, caption = false): string {
  const title = `${walletTitle({ authority: analysis.authority, label })} · Stress test`;
  const rows = analysis.stress.slice(0, 6);
  if (!rows.length) return formatPanel(title, ["No open positions."]);

  const { safety, fundingDrift, correlations, exposure } = analysis;
  const plan = safety ? escapeHtml(formatSafetyPlanLine({ ...safety, symbol: compact(safety.symbol, 18) })) : "Safety plan unavailable.";
  const needsAction = safety && !isAtSafetyTarget(safety);
  const target = needsAction ? `<b>To get ${displaySymbol(safety.symbol)} back to ${safety.targetLevel.toUpperCase()}</b>` : "";
  const distances = needsAction
    ? ` (${safety.targetSigma === null ? "" : `${signedFixed(safety.targetSigma)}σ · `}${signedFixed(safety.targetDistancePct * 100)}% away, now ${signedFixed(safety.currentDistancePct * 100)}%)`
    : "";
  const funding = fundingDrift
    ? `Funding moves ${displaySymbol(fundingDrift.symbol)} liq <code>${markPrice(fundingDrift.liqNow)} → ${markPrice(fundingDrift.liqIn7d)}</code> in 7 days at the current rate.`
    : "";
  const pairs = correlations.slice(0, 3).map(({ a, b, rho, effect }) =>
    `${displaySymbol(a)}/${displaySymbol(b)} <code>${rho.toFixed(2)}</code> · ${effect}`,
  );
  const exposureSides = exposure.flatMap(({ assetClass, longUsd, shortUsd }) => {
    const name = assetClass === "fx" ? "FX" : assetClass[0]!.toUpperCase() + assetClass.slice(1);
    return [
      ...(longUsd > 0 ? [`${name} long <code>${wholeUsd.format(longUsd)}</code>`] : []),
      ...(shortUsd > 0 ? [`${name} short <code>${wholeUsd.format(shortUsd)}</code>`] : []),
    ];
  });
  const full = formatPanel(title, [
    ...stressRows(rows, 2), "", ...(target ? [target + distances] : []), plan,
    ...(funding ? ["", funding] : []),
    ...(pairs.length || exposureSides.length ? [""] : []),
    ...(pairs.length ? [`<b>Correlation</b> (7d hourly) · ${pairs[0]}`, ...pairs.slice(1)] : []),
    ...(exposureSides.length ? [`<b>Exposure</b> · ${exposureSides.join(" · ")}`] : []),
  ], "Moves apply together. Spot collateral and resting orders stay fixed.");
  if (!caption || full.length <= 1024) return full;

  const safetyLines = target ? [target, plan] : [plan];
  for (let count = rows.length; count > 0; count--) {
    const summary = formatPanel(title, [...stressRows(rows.slice(0, count), 1), "", ...safetyLines]);
    if (summary.length <= 1024) return summary;
  }
  return formatPanel(title, safetyLines);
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
