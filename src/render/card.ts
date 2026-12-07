import { fileURLToPath } from "node:url";
import { renderAsync, type ResvgRenderOptions } from "@resvg/resvg-js";
import type { CardInput, CardRenderer } from "../core/ports.js";
import type { AccountRisk, AlertEvent, AlertLevel, PositionRisk } from "../core/types.js";
import { PCT_LADDER, SIGMA_LADDER } from "../risk/engine.js";
import { priceChart } from "./price-chart.js";
import { finite, fixed, INK, MISSING, MONO, monoSize, MUTED, percent, rule, RULE, shortText, text, units, usd } from "./svg.js";

const WIDTH = 1080;
const HEIGHT = 1350;
const LEFT = 54;
const RIGHT = WIDTH - LEFT;
const CONTENT = RIGHT - LEFT;
const FOOTER = 1264;
const BACKGROUND = "#0B0C10";
const LEVEL: Record<AlertLevel, string> = {
  ok: "#22C55E",
  watch: "#3B82F6",
  warning: "#EAB308",
  danger: "#F97316",
  critical: "#EF4444",
};

const renderOptions: ResvgRenderOptions = {
  font: {
    loadSystemFonts: false,
    defaultFontFamily: "Inter",
    fontFiles: [
      "Inter-Regular.ttf",
      "Inter-SemiBold.ttf",
      "Inter-Bold.ttf",
      "JetBrainsMono-Regular.ttf",
      "JetBrainsMono-Bold.ttf",
    ].map((name) => fileURLToPath(new URL(`../../assets/fonts/${name}`, import.meta.url))),
  },
};

function symbolOf(position: PositionRisk): string {
  return shortText(position.symbol.replace(/-PERP$/i, ""), 12) || MISSING;
}

function distanceText(position: PositionRisk, caption: string): string {
  const pct = position.distancePct;
  if (!finite(pct)) return MISSING;
  if (pct < 0) return "PAST LIQUIDATION";
  const value = percent(pct);
  return value === MISSING ? MISSING : `${value} ${caption}`;
}

function header({ risk, label, demo }: CardInput): string {
  const address = risk.authority;
  const shorthand = address.length > 9 ? `${address.slice(0, 4)}…${address.slice(-4)}` : address;
  const wallet = shortText(label ?? "", 18) || shortText(shorthand, 18) || MISSING;
  return `
    ${text(LEFT, 104, "EMBER", { family: MONO, size: 40, weight: 700, tracking: 4 })}
    ${demo ? text(222, 102, "DEMO · simulated path", { fill: MUTED, weight: 600 }) : ""}
    ${text(817, 102, wallet, { family: MONO, fill: MUTED, anchor: "end" })}
    <rect x="843" y="84" width="16" height="16" fill="${LEVEL[risk.level]}"/>
    ${text(873, 102, risk.level.toUpperCase(), { family: MONO, fill: LEVEL[risk.level], weight: 700 })}
    ${rule(LEFT, 141.5, RIGHT, 141.5)}
  `;
}

function alertBanner(alert: AlertEvent): string {
  const color = LEVEL[alert.level];
  const transition = `${alert.previousLevel.toUpperCase()} → ${alert.level.toUpperCase()}`;
  const title = alert.kind === "liquidated"
    ? "LIQUIDATION DETECTED"
    : `${alert.kind === "level_up" ? "RISK UP" : "RISK EASED"} · ${transition}`;
  const p = alert.position;
  return `
    <rect x="${LEFT}" y="161" width="4" height="${p ? 67 : 37}" fill="${color}"/>
    ${text(73, 187, title, { fill: color, weight: 700, tracking: 0.8, size: 28 })}
    ${p ? text(73, 222, `${symbolOf(p)} ${p.side} · ${distanceText(p, "from liquidation")}`, { fill: MUTED }) : ""}
    ${rule(LEFT, 246.5, RIGHT, 246.5)}
  `;
}

function distanceScale(position: PositionRisk) {
  const sigma = finite(position.distanceSigma);
  const ladder = sigma ? SIGMA_LADDER : PCT_LADDER;
  const limit = ladder.at(-1)![1];
  const penultimate = ladder.at(-2)![1];
  const max = limit + (limit - penultimate);
  const value = sigma ? position.distanceSigma : position.distancePct;
  return { sigma, ladder, max, value };
}

function gauge(position: PositionRisk, bottom: number): string {
  const { sigma, ladder, max, value } = distanceScale(position);
  const x = (distance: number) => LEFT + (distance / max) * CONTENT;
  const y = bottom - 67;
  const segments = [...ladder, ["ok", max] as const];
  const marker = finite(value) ? Math.min(RIGHT - 5, Math.max(LEFT + 5, x(value))) : null;
  return `
    <g aria-label="Distance scale">
      ${text(LEFT, y - 18, "Distance scale", { fill: MUTED })}
      ${text(RIGHT, y - 18, sigma ? "24h volatility (σ)" : "Percent of mark", { fill: MUTED, anchor: "end" })}
      ${segments.map(([level, end], index) => {
        const start = x(segments[index - 1]?.[1] ?? 0);
        const width = x(end) - start - (level === "ok" ? 0 : 4);
        return `<rect x="${start}" y="${y}" width="${width}" height="8" fill="${LEVEL[level]}" fill-opacity="0.72"/>`;
      }).join("")}
      ${marker === null ? "" : `<path d="M ${marker - 7} ${y - 5} h 14 l -7 19 Z" fill="${INK}" stroke="${BACKGROUND}" stroke-width="2"/>`}
      ${ladder.map(([, threshold]) =>
        text(x(threshold), y + 42, sigma ? `${threshold}σ` : `${threshold * 100}%`, { fill: MUTED, family: MONO, anchor: "middle" })
      ).join("")}
    </g>
  `;
}

function hero(input: CardInput, position: PositionRisk, top: number, bottom: number): string {
  const symbol = symbolOf(position);
  const market = `${symbol}-PERP`;
  const sideX = LEFT + market.length * 22.8 + 20;
  const mark = usd(position.markPrice, true);
  const distance = distanceText(position, "to liquidation");
  const showSigma = distance !== MISSING && (position.distancePct ?? -1) >= 0 && finite(position.distanceSigma);
  const readout = showSigma ? `${distance} · ${fixed(position.distanceSigma, "σ")}` : distance;
  return `
    <g aria-label="Highest-risk position">
      ${text(LEFT, top + 45, market, { family: MONO, weight: 700, size: 38 })}
      <rect x="${sideX}" y="${top + 15}" width="108" height="38" rx="4" stroke="${RULE}" fill="none"/>
      ${text(sideX + 54, top + 44, position.side.toUpperCase(), { family: MONO, anchor: "middle" })}
      ${text(RIGHT, top + 45, `${units(position.size)} ${symbol}`, { family: MONO, fill: MUTED, anchor: "end", size: 28 })}
      ${text(LEFT, top + 79, "Mark price", { fill: MUTED })}
      ${text(LEFT, top + 151, mark, { family: MONO, weight: 700, size: monoSize(mark, 450, 70) })}
      ${text(RIGHT, top + 146, readout, { fill: distance === MISSING ? MUTED : LEVEL[position.level], size: 30, weight: 600, anchor: "end" })}
      ${priceChart(position, input.history[position.symbol] ?? [], input.risk.at, {
        left: LEFT, right: RIGHT - 4, top: top + 184, bottom: bottom - 161,
      }, input.demo)}
      ${gauge(position, bottom)}
    </g>
  `;
}

function emptyHero(top: number, bottom: number): string {
  return text(LEFT, top + (bottom - top) / 2, "No open positions", { size: 48, weight: 600, fill: MUTED });
}

function accountStats(risk: AccountRisk, top: number): string {
  const column = CONTENT / 3;
  const middle = LEFT + column;
  const right = middle + column;
  const funding = risk.funding.last24hUsd;
  const fundingColor = !finite(funding) || funding === 0 ? MUTED : funding < 0 ? "#F87171" : LEVEL.ok;
  const fundingState = !finite(funding) ? "" : funding < 0 ? "paid" : funding > 0 ? "received" : "net flat";
  const ratio = finite(risk.bufferUsd) && finite(risk.equityUsd) && risk.equityUsd > 0
    ? Math.min(1, Math.max(0, risk.bufferUsd / risk.equityUsd))
    : 0;
  const equity = usd(risk.equityUsd);
  const buffer = usd(risk.bufferUsd);
  const fundingAmount = usd(Math.abs(funding));
  return `
    <g aria-label="Account">
      ${rule(LEFT, top + 0.5, RIGHT, top + 0.5)}
      ${rule(middle, top + 20, middle, top + 121)}
      ${rule(right, top + 20, right, top + 121)}
      ${text(LEFT, top + 42, "Equity", { fill: MUTED })}
      ${text(middle + 20, top + 42, "Margin buffer", { fill: MUTED })}
      ${text(right + 20, top + 42, "Funding 24h", { fill: MUTED })}
      ${text(LEFT, top + 91, equity, { family: MONO, size: monoSize(equity, column - 30, 40), weight: 700 })}
      ${text(middle + 20, top + 91, buffer, { family: MONO, size: monoSize(buffer, column - 40, 40), weight: 700 })}
      ${text(right + 20, top + 91, fundingAmount, { family: MONO, size: monoSize(fundingAmount, column - 40, 40), weight: 700, fill: fundingColor })}
      <rect x="${middle + 20}" y="${top + 113}" width="${column - 40}" height="5" fill="${RULE}"/>
      <rect x="${middle + 20}" y="${top + 113}" width="${(column - 40) * ratio}" height="5" fill="${MUTED}"/>
      ${text(right + 20, top + 124, fundingState, { fill: fundingColor })}
      ${finite(risk.funding.daysToEatBuffer)
        ? text(LEFT, top + 167, `Funding alone eats the buffer in ~${fixed(risk.funding.daysToEatBuffer)} days`, { fill: MUTED })
        : ""}
    </g>
  `;
}

function otherPositions(positions: PositionRisk[], top: number): string {
  if (positions.length === 0) return "";
  return `
    <g aria-label="Other positions">
      ${rule(LEFT, top + 0.5, RIGHT, top + 0.5)}
      ${text(LEFT, top + 39, "Other positions", { fill: MUTED, weight: 600 })}
      ${positions.map((p, index) => {
        const y = top + 86 + index * 60;
        const { value, max } = distanceScale(p);
        const barWidth = finite(value) ? Math.max(9, Math.min(172, (value / max) * 172)) : 0;
        return `
          ${text(LEFT, y, `${symbolOf(p)}-PERP`, { family: MONO, weight: 700, size: 28 })}
          ${text(370, y, p.side.toUpperCase(), { family: MONO, fill: MUTED })}
          ${text(829, y, percent(p.distancePct), { family: MONO, fill: LEVEL[p.level], anchor: "end" })}
          <rect x="${RIGHT - 172}" y="${y - 11}" width="172" height="5" fill="${RULE}"/>
          <rect x="${RIGHT - 172}" y="${y - 11}" width="${barWidth}" height="5" fill="${LEVEL[p.level]}"/>
        `;
      }).join("")}
    </g>
  `;
}

function footer(at: number): string {
  const date = new Date(at);
  const time = finite(date.getTime()) ? `${date.toISOString().slice(-13, -8)} UTC` : MISSING;
  return `
    ${rule(LEFT, FOOTER + 0.5, RIGHT, FOOTER + 0.5)}
    ${text(LEFT, 1313, "Read-only · Phoenix perps on Solana", { fill: MUTED })}
    ${text(RIGHT, 1313, `${time} · t.me/emberperpbot`, { fill: MUTED, anchor: "end" })}
  `;
}

export function riskCardSvg(input: CardInput): string {
  const { risk, alert } = input;
  const position = risk.positions[0];
  const others = risk.positions.slice(1, 4);
  const otherHeight = others.length ? 51 + 60 * others.length : 0;
  const statsHeight = 140 + (finite(risk.funding.daysToEatBuffer) ? 44 : 0);
  const heroTop = alert ? 264 : 164;
  const availableBottom = 1243 - otherHeight - statsHeight;
  const statsTop = position ? availableBottom : Math.min(availableBottom, heroTop + 580);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
    <rect width="${WIDTH}" height="${HEIGHT}" fill="${BACKGROUND}"/>
    ${header(input)}
    ${alert ? alertBanner(alert) : ""}
    ${position ? hero(input, position, heroTop, statsTop) : emptyHero(heroTop, statsTop)}
    ${accountStats(risk, statsTop)}
    ${otherPositions(others, statsTop + statsHeight)}
    ${footer(risk.at)}
  </svg>`;
}

export function createCardRenderer(): CardRenderer {
  return {
    async riskCard(input) {
      const image = await renderAsync(riskCardSvg(input), renderOptions);
      return image.asPng();
    },
  };
}
