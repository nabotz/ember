// Assembles the demo video: title card, one segment per narration line
// (screen-recording cut + caption panel + voice-over), end card.
// Inputs: video/cuts.json, video/build/vo/*.wav, video/build/stills/*.png.
// Output: video/ember-demo-final.mp4 (1920x1080, 30 fps, burned-in subtitles, loudness-normalized)
// and video/ember-demo.srt. Needs ffmpeg/ffprobe.
// Usage: tsx scripts/video/build.ts [cuts.json]
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cuesFromAlignment, toAss, toSrt, type Cue } from "./subtitles.js";

interface Cut {
  /** Narration id, e.g. "02-radar". */
  id: string;
  /** Source recording and the span to use, in seconds. */
  src: string;
  start: number;
  end: number;
  /** Optional ffmpeg crop "w:h:x:y" applied to the source first (e.g. a recorder's content area). */
  crop?: string;
  /** Override the speed-up cap for this cut (default MAX_SPEED). */
  maxSpeed?: number;
}

const FPS = 30;
const TAIL = 0.6; // breathing room after each line
const MAX_SPEED = 8;
const BG = "0x0B0C10";
const build = "video/build";

const run = (args: string[]) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args], { stdio: "inherit" });
const duration = (file: string) =>
  Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file]).toString().trim());
const encode = ["-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p", "-r", String(FPS), "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2"];

async function still(name: string, png: string, seconds: number, vo?: string) {
  const out = join(build, `seg-${name}.mp4`);
  const audio = vo ? ["-i", vo] : ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"];
  const d = vo ? duration(vo) + TAIL : seconds;
  run(["-loop", "1", "-framerate", String(FPS), "-i", png, ...audio, "-filter_complex", `[1:a]apad=whole_dur=${d}[a]`, "-map", "0:v", "-map", "[a]", "-t", String(d), ...encode, out]);
  return out;
}

/** Full-frame slides revealed over one narration line (the hook). `at` = fraction of the line where each slide starts. */
async function slides(name: string, pngs: string[], at: number[], vo: string) {
  const d = duration(vo) + TAIL;
  const list = join(build, `${name}.txt`);
  const rel = (p: string) => p.replaceAll("\\", "/").replace(/^video\/build\//, "");
  const lines = pngs.map((p, i) => `file '${rel(p)}'\nduration ${(((at[i + 1] ?? 1) - at[i]!) * d).toFixed(3)}`);
  // The concat demuxer needs the last file repeated to honour its duration.
  await writeFile(list, [...lines, `file '${rel(pngs.at(-1)!)}'`].join("\n"));
  const out = join(build, `seg-${name}.mp4`);
  run(["-f", "concat", "-safe", "0", "-i", list, "-i", vo, "-filter_complex", `[0:v]fps=${FPS},format=yuv420p[v];[1:a]apad=whole_dur=${d}[a]`, "-map", "[v]", "-map", "[a]", "-t", String(d), ...encode, out]);
  return out;
}

async function segment(cut: Cut) {
  const vo = join(build, "vo", `${cut.id}.wav`);
  const spoken = duration(vo) + TAIL;
  const span = cut.end - cut.start;
  // Long waits (the demo playing out) are sped up to fit the narration; short shots play at 1x and hold.
  const speed = Math.min(cut.maxSpeed ?? MAX_SPEED, Math.max(1, span / spoken));
  // If even MAX_SPEED can't fit the span, let the footage finish after the line ends.
  const target = Math.max(spoken, span / speed);
  const out = join(build, `seg-${cut.id}.mp4`);
  run([
    "-f", "lavfi", "-i", `color=c=${BG}:s=1920x1080:r=${FPS}`,
    "-ss", String(cut.start), "-to", String(cut.end), "-i", cut.src,
    "-i", join(build, "stills", `cap-${cut.id}.png`),
    "-i", vo,
    "-filter_complex",
    [
      // Footage fits a 900x1000 box in the left half, with a hairline border.
      `[1:v]${cut.crop ? `crop=${cut.crop},` : ""}setpts=(PTS-STARTPTS)/${speed},fps=${FPS},scale=900:1000:force_original_aspect_ratio=decrease,pad=iw+4:ih+4:2:2:color=0x23262F,tpad=stop_mode=clone:stop_duration=${target}[f]`,
      `[0:v][f]overlay=x=(960-w)/2:y=(1080-h)/2:shortest=0[b]`,
      `[b][2:v]overlay=0:0[v]`,
      `[3:a]apad=whole_dur=${target}[a]`,
    ].join(";"),
    "-map", "[v]", "-map", "[a]", "-t", String(target), ...encode, out,
  ]);
  console.log(`${cut.id}: ${span.toFixed(1)}s of footage at ${speed.toFixed(2)}x → ${target.toFixed(1)}s`);
  return out;
}

const cuts: Cut[] = JSON.parse(await readFile(process.argv[2] ?? "video/cuts.json", "utf8"));
await mkdir(build, { recursive: true });
const stills = join(build, "stills");
// Each part remembers which narration line starts at its beginning (for subtitles).
const parts: { file: string; vo?: string }[] = [
  { file: await slides("hook", [1, 2, 3].map((n) => join(stills, `hook-${n}.png`)), [0, 0.42, 0.72], join(build, "vo", "00-hook.wav")), vo: "00-hook" },
  { file: await still("title", join(stills, "title.png"), 2.5) },
];
for (const cut of cuts) parts.push({ file: await segment(cut), vo: cut.id });
parts.push({ file: await still("end", join(build, "stills", "end.png"), 0, join(build, "vo", "09-end.wav")), vo: "09-end" });

const list = join(build, "concat.txt");
await writeFile(list, parts.map((p) => `file '${p.file.replaceAll("\\", "/").replace(/^video\/build\//, "")}'`).join("\n"));
run(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-movflags", "+faststart", "video/ember-demo.mp4"]);

// Subtitles: narration timing (from the TTS alignment) shifted to where each part starts.
const cues: Cue[] = [];
let offset = 0;
for (const part of parts) {
  const align = part.vo && join(build, "vo", `${part.vo}.align.json`);
  if (align && existsSync(align)) cues.push(...cuesFromAlignment(JSON.parse(await readFile(align, "utf8")), offset));
  offset += duration(part.file);
}
await writeFile(join(build, "subs.ass"), toAss(cues));
await writeFile("video/ember-demo.srt", toSrt(cues));

run([
  "-i", "video/ember-demo.mp4",
  "-vf", `subtitles=filename=${join(build, "subs.ass").replaceAll("\\", "/")}:fontsdir=assets/fonts`,
  "-af", "loudnorm=I=-16:TP=-1.5:LRA=11",
  ...encode, "-movflags", "+faststart", "video/ember-demo-final.mp4",
]);
console.log(`video/ember-demo-final.mp4 · ${duration("video/ember-demo-final.mp4").toFixed(1)}s · ${cues.length} subtitle cues`);
