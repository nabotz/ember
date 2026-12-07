// Image risk card: one number that matters (distance to liquidation), the
// price path against the liquidation line, and three supporting figures.
import { fileURLToPath } from "node:url";
import { renderAsync, type ResvgRenderOptions } from "@resvg/resvg-js";
import type { CardInput, CardRenderer } from "../core/ports.js";
import type { AlertEvent, AlertLevel, PositionRisk, PricePoint } from "../core/types.js";
import { finite, INK, MISSING, MONO, MUTED, percent, shortText, text, usd } from "./svg.js";

const WIDTH = 1200;
const HEIGHT = 675;
const PAD = 72;
const BACKGROUND = "#0B0C10";
const LEVEL: Record<AlertLevel, string> = {
  ok: "#22C55E",
  watch: "#3B82F6",
  warning: "#EAB308",
  danger: "#F97316",
  critical: "#EF4444",
};
const GAIN = "#22C55E";
const LOSS = "#EF4444";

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

const shortAddress = (a: string) => (a.length > 9 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);

function status(level: AlertLevel, alert?: AlertEvent): string {
  if (alert?.kind === "liquidated") return "LIQUIDATED";
  if (alert) return `${alert.previousLevel.toUpperCase()} → ${alert.level.toUpperCase()}`;
  return level.toUpperCase();
}

function header({ risk, label, demo, alert }: CardInput): string {
  const who = demo ? "DEMO" : shortText(label ?? "", 20) || shortAddress(risk.authority);
  const level = alert?.level ?? risk.level;
  return `
    ${text(PAD, 104, "EMBER", { family: MONO, size: 26, weight: 700, tracking: 5 })}
    ${text(PAD + 150, 104, who, { family: MONO, size: 26, fill: MUTED })}
    <rect x="${WIDTH - PAD - 14}" y="86" width="14" height="14" fill="${LEVEL[level]}"/>
    ${text(WIDTH - PAD - 28, 104, status(level, alert), { family: MONO, size: 26, weight: 700, fill: LEVEL[level], anchor: "end" })}
  `;
}

/** Price path and liquidation line; no axes, no fill. */
function chart(p: PositionRisk, history: PricePoint[], at: number, box: { x: number; y: number; w: number; h: number }): string {
  const points = history.filter((pt) => finite(pt.price) && finite(pt.t) && pt.t < at).sort((a, b) => a.t - b.t);
  if (finite(p.markPrice)) points.push({ t: at, price: p.markPrice });
  const liq = finite(p.liquidationPrice) ? p.liquidationPrice : null;
  if (points.length < 2 && liq === null) return "";

  const prices = points.map((pt) => pt.price).concat(liq ?? []);
  let lo = Math.min(...prices);
  let hi = Math.max(...prices);
  const pad = (hi - lo || Math.abs(hi) * 0.02 || 1) * 0.12;
  lo -= pad;
  hi += pad;
  const y = (price: number) => box.y + ((hi - price) / (hi - lo)) * box.h;
  const t0 = points[0]?.t ?? at;
  const span = (points.at(-1)?.t ?? at) - t0 || 1;
  const x = (t: number) => box.x + ((t - t0) / span) * box.w;

  const path = points.map((pt, i) => `${i ? "L" : "M"} ${x(pt.t).toFixed(1)} ${y(pt.price).toFixed(1)}`).join(" ");
  const last = points.at(-1);
  const color = LEVEL[p.level];
  return `
    ${liq === null ? "" : `<path d="M ${box.x} ${y(liq).toFixed(1)} H ${box.x + box.w}" stroke="${color}" stroke-width="2" stroke-dasharray="10 8"/>
    ${text(box.x, y(liq) + (y(liq) > box.y + box.h - 30 ? -12 : 34), "liq", { family: MONO, size: 22, fill: color })}`}
    ${points.length > 1 ? `<path d="${path}" fill="none" stroke="${INK}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>` : ""}
    ${last ? `<circle cx="${x(last.t).toFixed(1)}" cy="${y(last.price).toFixed(1)}" r="6" fill="${INK}"/>` : ""}
  `;
}

function hero(p: PositionRisk | undefined): string {
  if (!p) {
    return `${text(PAD, 380, MISSING, { size: 150, weight: 700, fill: MUTED })}
      ${text(PAD, 440, "No open positions", { size: 32, fill: MUTED })}`;
  }
  const pct = p.distancePct;
  const color = LEVEL[p.level];
  if (!finite(pct)) {
    return `${text(PAD, 380, MISSING, { size: 150, weight: 700, fill: MUTED })}
      ${text(PAD, 440, "no liquidation price", { size: 32, fill: MUTED })}`;
  }
  if (pct < 0) {
    return `${text(PAD, 380, "Past liq", { size: 120, weight: 700, fill: color })}
      ${text(PAD, 440, "mark is beyond the liquidation price", { size: 32, fill: MUTED })}`;
  }
  const sigma = finite(p.distanceSigma) ? ` · ${p.distanceSigma.toFixed(1)}× daily move` : "";
  return `${text(PAD, 380, percent(pct), { size: 150, weight: 700, fill: color })}
    ${text(PAD, 440, `to liquidation${sigma}`, { size: 32, fill: MUTED })}`;
}

function stat(x: number, label: string, value: string, fill = INK): string {
  return `${text(x, 560, label, { size: 24, fill: MUTED })}
    ${text(x, 606, value, { family: MONO, size: 36, fill })}`;
}

function signedUsd(v: number): string {
  const s = usd(Math.abs(v));
  return s === MISSING ? s : `${v < 0 ? "−" : "+"}${s}`;
}

export function riskCardSvg(input: CardInput): string {
  const { risk, history } = input;
  const p = risk.positions[0];
  const title = p ? `${shortText(p.symbol, 12)}-PERP` : "No positions";
  const side = p ? `${p.side.toUpperCase()} ${Number(p.size.toPrecision(6))}` : "";
  const stats = p
    ? stat(PAD, "Mark", usd(p.markPrice, true)) +
      stat(PAD + 300, "Liq", usd(p.liquidationPrice, true)) +
      stat(PAD + 600, "PnL", finite(p.unrealizedPnlUsd) ? signedUsd(p.unrealizedPnlUsd) : MISSING, (p.unrealizedPnlUsd ?? 0) < 0 ? LOSS : GAIN)
    : stat(PAD, "Equity", usd(risk.equityUsd)) + stat(PAD + 300, "Buffer", usd(risk.bufferUsd));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
    <rect width="${WIDTH}" height="${HEIGHT}" fill="${BACKGROUND}"/>
    ${header(input)}
    ${text(PAD, 214, title, { size: 40, weight: 600 })}
    ${p ? text(PAD + 26 * title.length + 24, 214, side, { size: 40, fill: MUTED }) : ""}
    ${hero(p)}
    ${p ? chart(p, history[p.symbol] ?? [], risk.at, { x: 700, y: 170, w: WIDTH - PAD - 700, h: 290 }) : ""}
    ${stats}
  </svg>`;
}

export function createCardRenderer(): CardRenderer {
  return {
    async riskCard(input) {
      const png = await renderAsync(riskCardSvg(input), renderOptions);
      return png.asPng();
    },
  };
}
