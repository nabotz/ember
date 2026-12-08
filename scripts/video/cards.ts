// Stills for the demo video, in the same restrained style as the risk card:
// title and end cards (1920x1080) and one transparent caption panel per
// narration line. Writes video/build/stills/*.png.
// Usage: tsx scripts/video/cards.ts
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { renderAsync } from "@resvg/resvg-js";

const W = 1920;
const H = 1080;
const BG = "#0B0C10";
const INK = "#F4F5F7";
const MUTED = "#8B90A0";
const EMBER = "#FF6A2B";
const fonts = ["Inter-Regular.ttf", "Inter-SemiBold.ttf", "Inter-Bold.ttf", "JetBrainsMono-Regular.ttf", "JetBrainsMono-Bold.ttf"].map((n) =>
  fileURLToPath(new URL(`../../assets/fonts/${n}`, import.meta.url)),
);

const esc = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Greedy word wrap by character budget (Inter averages ~0.5em per char). */
function wrap(text: string, maxChars: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && (line + " " + word).length > maxChars) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines;
}

async function png(svg: string, file: string) {
  const out = (await renderAsync(svg, { font: { loadSystemFonts: false, fontFiles: fonts, defaultFontFamily: "Inter" } })).asPng();
  await writeFile(file, out);
  console.log(file);
}

const frame = (body: string, transparent = false) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${transparent ? "" : `<rect width="${W}" height="${H}" fill="${BG}"/>`}${body}</svg>`;

const wordmark = (x: number, y: number, size = 30) =>
  `<text x="${x}" y="${y}" fill="${INK}" font-family="JetBrains Mono" font-weight="700" font-size="${size}" letter-spacing="${size / 5}">EMBER</text>`;

await mkdir("video/build/stills", { recursive: true });
const cardB64 = (await readFile("docs/cards/demo-critical.png")).toString("base64");

// Title: what it is, in two lines.
await png(
  frame(`
    ${wordmark(160, 420, 72)}
    <text x="160" y="540" fill="${INK}" font-family="Inter" font-weight="600" font-size="64">Liquidation alerts for Phoenix perps.</text>
    <text x="160" y="620" fill="${MUTED}" font-family="Inter" font-size="40">Read-only Telegram bot · no wallet connect, no signing</text>
    <path d="M 160 720 H 560" stroke="${EMBER}" stroke-width="6" stroke-dasharray="28 18"/>
  `),
  "video/build/stills/title.png",
);

// End: where to try it, and the accuracy claim with its numbers.
await png(
  frame(`
    ${wordmark(160, 300, 56)}
    <text x="160" y="430" fill="${MUTED}" font-family="Inter" font-size="34">Liquidation price, same account</text>
    <text x="160" y="500" fill="${MUTED}" font-family="JetBrains Mono" font-size="44">Phoenix</text>
    <text x="460" y="500" fill="${INK}" font-family="JetBrains Mono" font-size="44">$214.01</text>
    <text x="160" y="560" fill="${MUTED}" font-family="JetBrains Mono" font-size="44">Ember</text>
    <text x="460" y="560" fill="${INK}" font-family="JetBrains Mono" font-size="44">$214.00</text>
    <image x="900" y="290" width="900" height="506" href="data:image/png;base64,${cardB64}"/>
    <rect x="900" y="290" width="900" height="506" fill="none" stroke="#23262F" stroke-width="2"/>
    <text x="160" y="720" fill="${INK}" font-family="Inter" font-weight="600" font-size="52">t.me/emberperpbot</text>
    <text x="160" y="790" fill="${MUTED}" font-family="Inter" font-size="40">github.com/nabotz/ember</text>
  `),
  "video/build/stills/end.png",
);

// Hook: a real Dec 7 event, revealed row by row (hook-1..3). Values from Ember's radar
// output at 14:49 UTC and Phoenix's liquidation history for the same wallet.
const CRIT = "#EF4444";
const hookRows = [
  { time: "14:49 UTC", who: "EMBER RADAR", whoFill: EMBER, what: "BTC short · 1.2% to liquidation", detail: "predicted liquidation price $46,944" },
  { time: "15:03 UTC", who: "PHOENIX", whoFill: MUTED, what: "BTC short liquidated at $46,993", detail: "tx 5aDzyw2cwhjs…JKL7RTyK2" },
  { time: "15:38 UTC", who: "PHOENIX", whoFill: MUTED, what: "ETH short liquidated at $1,478.90", detail: "Ember predicted $1,477.80 · tx 4DABSmV4Gnnh…gSTRLqv" },
];
for (let n = 1; n <= hookRows.length; n++) {
  const rows = hookRows.slice(0, n).map((r, i) => {
    const y = 420 + i * 170;
    return `
      <text x="160" y="${y}" fill="${MUTED}" font-family="JetBrains Mono" font-size="34">${r.time}</text>
      <text x="420" y="${y}" fill="${r.whoFill}" font-family="JetBrains Mono" font-weight="700" font-size="30" letter-spacing="3">${r.who}</text>
      <text x="720" y="${y}" fill="${i ? CRIT : INK}" font-family="Inter" font-weight="600" font-size="44">${esc(r.what)}</text>
      <text x="720" y="${y + 52}" fill="${MUTED}" font-family="JetBrains Mono" font-size="28">${esc(r.detail)}</text>
      <path d="M 160 ${y + 95} H 1760" stroke="#23262F" stroke-width="2"/>`;
  });
  await png(
    frame(`
      ${wordmark(160, 200, 30)}
      <text x="160" y="270" fill="${MUTED}" font-family="Inter" font-size="34">December 7, 2026 · wallet 6VAH…2EoT · public on-chain data</text>
      ${rows.join("")}
    `),
    `video/build/stills/hook-${n}.png`,
  );
}

// Caption panels: right half of the frame, transparent, footage sits on the left.
const lines: { id: string; caption: string }[] = JSON.parse(await readFile("scripts/video/narration.json", "utf8"));
for (const { id, caption } of lines.filter((l) => l.caption)) {
  const rows = wrap(caption, 30);
  const top = H / 2 - (rows.length * 64) / 2 + 40;
  const text = rows
    .map((r, i) => `<text x="1000" y="${top + i * 64}" fill="${INK}" font-family="Inter" font-weight="600" font-size="48">${esc(r)}</text>`)
    .join("");
  await png(frame(`${wordmark(1000, 150, 28)}${text}`, true), `video/build/stills/cap-${id}.png`);
}
