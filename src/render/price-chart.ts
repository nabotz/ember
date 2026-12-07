import type { PositionRisk, PricePoint } from "../core/types.js";
import { finite, MONO, MUTED, rule, text, usd } from "./svg.js";

const LIQ_RED = "#EF4444";
const MARK = "#D7D9E0";

interface ChartBounds {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface PlotPoint {
  x: number;
  y: number;
}

function coord(value: number): string {
  return value.toFixed(1);
}

function smoothLine(points: PlotPoint[]): string {
  const slopes = points.slice(1).map((end, i) => {
    const start = points[i]!;
    return end.x === start.x ? 0 : (end.y - start.y) / (end.x - start.x);
  });
  const tangents = points.map((_, i) => {
    const before = slopes[i - 1];
    const after = slopes[i];
    if (before === undefined) return after ?? 0;
    if (after === undefined) return before;
    if (before === 0 || Math.sign(before) !== Math.sign(after)) return 0;
    // A harmonic mean keeps the controls within each segment's price range.
    return (2 * before * after) / (before + after);
  });
  let line = `M ${coord(points[0]!.x)} ${coord(points[0]!.y)}`;
  for (let i = 1; i < points.length; i++) {
    const start = points[i - 1]!;
    const end = points[i]!;
    const step = (end.x - start.x) / 3;
    const control1 = `${coord(start.x + step)} ${coord(start.y + step * tangents[i - 1]!)}`;
    const control2 = `${coord(end.x - step)} ${coord(end.y - step * tangents[i]!)}`;
    line += ` C ${control1}, ${control2}, ${coord(end.x)} ${coord(end.y)}`;
  }
  return line;
}

export function priceChart(
  position: PositionRisk,
  history: PricePoint[],
  at: number,
  { left, right, top, bottom }: ChartBounds,
  demo: boolean,
): string {
  const mark = finite(position.markPrice) ? position.markPrice : null;
  const liq = finite(position.liquidationPrice) ? position.liquidationPrice : null;
  const now = new Date(at).getTime();
  const precedesMark = (t: number) => !finite(now) || (mark === null ? t <= now : t < now);
  const points = history
    .filter(({ t, price }) => Math.abs(t) <= 8.64e15 && finite(price) && precedesMark(t))
    .sort((a, b) => a.t - b.t);
  const lastTime = points.at(-1)?.t ?? 0;
  if (mark !== null) points.push({ t: finite(now) ? now : lastTime + 1, price: mark });

  let min = liq ?? points[0]?.price ?? 0;
  let max = min;
  for (const point of points) {
    min = Math.min(min, point.price);
    max = Math.max(max, point.price);
  }

  // Normalize before padding so even very small or large finite prices have safe coordinates.
  const scale = Math.max(Math.abs(min), Math.abs(max)) || 1;
  const span = max / scale - min / scale;
  const padding = Math.max(span * 0.14, 0.002);
  const low = min >= 0 ? Math.max(0, min / scale - padding) : min / scale - padding;
  const high = max / scale + padding;
  const axisLow = usd(points.length || liq !== null ? Math.max(-Number.MAX_VALUE, low * scale) : null, true);
  const axisHigh = usd(points.length || liq !== null ? Math.min(Number.MAX_VALUE, high * scale) : null, true);
  const plotLeft = left + Math.max(axisLow.length, axisHigh.length) * 16 + 18;
  const priceY = (price: number) => top + ((high - price / scale) / (high - low)) * (bottom - top);
  const firstTime = points[0]?.t ?? 0;
  const duration = (points.at(-1)?.t ?? 0) - firstTime;
  const hasHistory = duration > 0;
  const placeholderY = priceY(points.at(-1)?.price ?? liq ?? 0);
  const line = hasHistory
    ? smoothLine(points.map(({ t, price }) => ({
      x: plotLeft + ((t - firstTime) / duration) * (right - plotLeft),
      y: priceY(price),
    })))
    : `M ${plotLeft} ${coord(placeholderY)} H ${right}`;

  let zone = "";
  let liquidationLine = "";
  if (liq !== null) {
    const y = priceY(liq);
    const zoneTop = position.side === "long" ? y : top;
    const zoneBottom = position.side === "long" ? bottom : y;
    zone = `<rect x="${plotLeft}" y="${coord(zoneTop)}" width="${right - plotLeft}" height="${coord(zoneBottom - zoneTop)}" fill="${LIQ_RED}" fill-opacity="0.10"/>`;
    const caption = `LIQ ${usd(liq, true)}`;
    const labelAbove = y - top > 34;
    const labelTop = labelAbove ? y - 34 : y + 4;
    liquidationLine = `
      <path d="M ${plotLeft} ${coord(y)} H ${right}" stroke="${LIQ_RED}" stroke-width="1.5" stroke-dasharray="8 7"/>
      <rect x="${plotLeft + 8}" y="${coord(labelTop)}" width="${caption.length * 16 + 20}" height="30" rx="2" fill="#0B0C10"/>
      ${text(plotLeft + 18, labelTop + 24, caption, { family: MONO, fill: "#F87171", weight: 700 })}
    `;
  }

  return `
    <g aria-label="Mark price history">
      ${rule(plotLeft, top, right, top)}
      ${rule(plotLeft, (top + bottom) / 2, right, (top + bottom) / 2)}
      ${rule(plotLeft, bottom, right, bottom)}
      ${zone}
      ${hasHistory ? `<path d="${line} V ${bottom} H ${plotLeft} Z" fill="${MARK}" fill-opacity="0.045"/>` : ""}
      ${hasHistory || mark !== null || points.length > 0 ? `<path d="${line}" fill="none" stroke="${MARK}" stroke-width="2" stroke-opacity="${hasHistory ? 1 : 0.55}"${hasHistory ? "" : ' stroke-dasharray="4 5"'}/>` : ""}
      ${liquidationLine}
      ${mark === null ? "" : `<circle cx="${right}" cy="${coord(priceY(mark))}" r="4" fill="${MARK}"/>`}
      ${text(plotLeft - 14, top + 9, axisHigh, { family: MONO, fill: MUTED, anchor: "end" })}
      ${text(plotLeft - 14, bottom + 9, axisLow, { family: MONO, fill: MUTED, anchor: "end" })}
      ${text(plotLeft, bottom + 38, demo ? "scenario replay" : "last 48h", { fill: MUTED })}
      ${hasHistory ? "" : text(right, bottom + 38, "No price history", { fill: MUTED, anchor: "end" })}
    </g>
  `;
}
