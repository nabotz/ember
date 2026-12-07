// Bot description animation (the picture above the description in an empty
// chat): the real risk card walking through the /demo scenario.
// Writes docs/brand/welcome.{mp4,gif,png} at 640x360. Needs ffmpeg on PATH.
// Usage: tsx scripts/render-welcome.ts
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReplay } from "../src/data/replay-source.js";
import { createCardRenderer } from "../src/render/card.js";
import { createRiskService } from "../src/risk/service.js";

const FPS = 8;
const START = 1_000_000_000_000;
// Seconds into the scenario: a smooth slide from calm to critical.
const times = Array.from({ length: 30 }, (_, i) => Math.round((i / 29) * 115));

let t = START;
const { source, demo } = createReplay({ clock: () => t });
const risk = createRiskService(source);
const cards = createCardRenderer();
const authority = demo.start(1);
const dir = await mkdtemp(join(tmpdir(), "ember-welcome-"));

let frame = 0;
const write = async (png: Uint8Array, copies = 1) => {
  for (let i = 0; i < copies; i++) await writeFile(join(dir, `f${String(frame++).padStart(4, "0")}.png`), png);
};

for (const [i, s] of times.entries()) {
  t = START + s * 1000;
  const r = await risk.getRisk(authority);
  const symbol = r.positions[0]?.symbol ?? "SOL";
  const png = await cards.riskCard({ risk: r, history: { [symbol]: await risk.getPriceHistory(authority, symbol) }, demo: true });
  // Linger on the opening and on the critical end state.
  await write(png, i === 0 ? FPS : i === times.length - 1 ? FPS * 2 : 1);
}

await mkdir("docs/brand", { recursive: true });
const input = ["-y", "-loglevel", "error", "-framerate", String(FPS), "-i", join(dir, "f%04d.png")];
execFileSync("ffmpeg", [...input, "-vf", "scale=640:360:flags=lanczos", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", "docs/brand/welcome.mp4"]);
execFileSync("ffmpeg", [...input, "-vf", "scale=640:360:flags=lanczos,split[a][b];[a]palettegen=max_colors=64[p];[b][p]paletteuse=dither=none", "-loop", "0", "docs/brand/welcome.gif"]);
execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", join(dir, `f${String(frame - 1).padStart(4, "0")}.png`), "-vf", "scale=640:360:flags=lanczos", "docs/brand/welcome.png"]);
await rm(dir, { recursive: true });
console.log(`frames ${frame} · docs/brand/welcome.mp4 · welcome.gif · welcome.png`);
