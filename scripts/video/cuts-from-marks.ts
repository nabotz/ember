// Turns the recorder's step marks into video/cuts.json for build.ts.
// The intro segment uses the bot's description animation instead of a chat shot.
// Usage: tsx scripts/video/cuts-from-marks.ts <marks.json> <recording.mp4>
import { readFile, writeFile } from "node:fs/promises";

const [marksPath, src] = process.argv.slice(2);
if (!marksPath || !src) throw new Error("usage: cuts-from-marks <marks.json> <recording.mp4>");
const marks: Record<string, number> = JSON.parse(await readFile(marksPath, "utf8"));

const ids = ["02-radar", "03-card", "04-stress", "05-demo", "06-paste", "07-rates", "08-qa"];
const cuts = [
  { id: "01-intro", src: "docs/brand/welcome.mp4", start: 0, end: 6.5 },
  ...ids.map((id) => {
    const start = marks[`${id}.start`];
    const end = marks[`${id}.end`];
    if (start === undefined || end === undefined) throw new Error(`missing marks for ${id}`);
    return { id, src, start: Math.max(0, start - 0.3), end: end + 0.3 };
  }),
];
await writeFile("video/cuts.json", JSON.stringify(cuts, null, 2) + "\n");
console.log(cuts.map((c) => `${c.id} ${c.start.toFixed(1)}–${c.end.toFixed(1)}`).join("\n"));
