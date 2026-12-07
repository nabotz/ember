// Bot profile picture. Telegram crops it to a circle, so everything sits in
// the central ~70%. Writes docs/brand/avatar-*.png (640x640).
// Usage: tsx scripts/render-avatar.ts
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { renderAsync } from "@resvg/resvg-js";

const SIZE = 640;
const BG = "#0B0C10";
const INK = "#F4F5F7";
const EMBER = "#FF6A2B";

const fonts = ["Inter-Bold.ttf", "JetBrainsMono-Bold.ttf"].map((n) =>
  fileURLToPath(new URL(`../assets/fonts/${n}`, import.meta.url)),
);

/** The product in one picture: a price line falling toward a dashed liquidation line. */
const chartMark = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <rect width="${SIZE}" height="${SIZE}" fill="${BG}"/>
  <path d="M 140 220 L 245 268 L 318 250 L 400 334 L 474 372" fill="none" stroke="${INK}" stroke-width="22" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="474" cy="372" r="24" fill="${INK}"/>
  <path d="M 140 440 H 498" stroke="${EMBER}" stroke-width="18" stroke-dasharray="38 26" stroke-linecap="butt"/>
</svg>`;

/** Monogram: E with the level-marker square used on the cards. */
const monogram = `<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 ${SIZE} ${SIZE}">
  <rect width="${SIZE}" height="${SIZE}" fill="${BG}"/>
  <text x="274" y="402" fill="${INK}" font-family="JetBrains Mono" font-weight="700" font-size="300" text-anchor="middle">E</text>
  <rect x="384" y="356" width="46" height="46" fill="${EMBER}"/>
</svg>`;

await mkdir("docs/brand", { recursive: true });
for (const [name, svg] of [["avatar-chart", chartMark], ["avatar-monogram", monogram]] as const) {
  const png = (await renderAsync(svg, { font: { loadSystemFonts: false, fontFiles: fonts, defaultFontFamily: "Inter" } })).asPng();
  await writeFile(`docs/brand/${name}.png`, png);
  console.log(`docs/brand/${name}.png`);
}
