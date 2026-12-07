export const INK = "#F4F5F7";
export const MUTED = "#8B90A0";
export const RULE = "#23262F";
export const MISSING = "—";
export const SANS = "Inter";
export const MONO = "JetBrains Mono";

const usdNumber = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const smallPrice = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 6 });
const decimal = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const compact = new Intl.NumberFormat("en-US", { notation: "scientific", maximumFractionDigits: 2 });

export function finite(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function usd(value: number | null, isPrice = false): string {
  if (!finite(value)) return MISSING;
  const magnitude = Math.abs(value);
  if (magnitude >= 1e12 || (isPrice && magnitude > 0 && magnitude < 1e-6)) {
    return `${value < 0 ? "-" : ""}$${compact.format(magnitude)}`;
  }
  if (isPrice && magnitude > 0 && magnitude < 1) return `$${smallPrice.format(value)}`;
  return usdNumber.format(value);
}

export function units(value: number): string {
  if (!finite(value)) return MISSING;
  return Math.abs(value) >= 1e12 ? compact.format(value) : decimal.format(value);
}

export function fixed(value: number | null, suffix = ""): string {
  if (!finite(value)) return MISSING;
  return `${Math.abs(value) >= 1e6 ? compact.format(value) : value.toFixed(1)}${suffix}`;
}

export function percent(value: number | null): string {
  return fixed(finite(value) ? 100 * value : null, "%");
}

function xml(value: string): string {
  return value
    .replace(/[\u0000-\u001F\uFFFE\uFFFF\p{Surrogate}]/gu, " ")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function shortText(value: string, max: number): string {
  const clean = value
    .replace(/[#*0-9]\uFE0F?\u20E3|[\p{Extended_Pictographic}\p{Regional_Indicator}\p{Emoji_Modifier}\u200D\uFE0F]/gu, "")
    .trim();
  const chars = [...clean];
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : clean;
}

interface TextStyle {
  fill?: string;
  size?: number;
  weight?: 400 | 600 | 700;
  family?: typeof SANS | typeof MONO;
  anchor?: "start" | "end" | "middle";
  tracking?: number;
}

export function text(x: number, y: number, value: string, style: TextStyle = {}): string {
  const { fill = INK, size = 26, weight = 400, family = SANS, anchor = "start", tracking = 0 } = style;
  return `<text x="${x}" y="${y}" fill="${fill}" font-family="${family}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}" letter-spacing="${tracking}">${xml(value)}</text>`;
}

export function monoSize(value: string, maxWidth: number, preferred: number): number {
  return Math.max(26, Math.min(preferred, Math.floor(maxWidth / (0.6 * value.length))));
}

export function rule(x1: number, y1: number, x2: number, y2: number, stroke = RULE): string {
  return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}"/>`;
}
