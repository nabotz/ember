// Narration with ElevenLabs (needs ELEVENLABS_API_KEY in .env, text-to-speech permission).
// Writes video/build/vo/<id>.wav (48 kHz stereo) and <id>.align.json (per-character timing,
// used for subtitles) for build.ts.
// Usage: tsx scripts/video/voiceover-elevenlabs.ts [voiceId] [modelId]
// Default: Brian (nPczCjzI2devNBz1zQrb) on eleven_v3.
import "dotenv/config";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const key = process.env.ELEVENLABS_API_KEY;
if (!key) throw new Error("ELEVENLABS_API_KEY is not set in .env");
const voice = process.argv[2] ?? "nPczCjzI2devNBz1zQrb";
const model = process.argv[3] ?? "eleven_v3";
const out = "video/build/vo";

interface Alignment {
  characters: string[];
  character_start_times_seconds: number[];
  character_end_times_seconds: number[];
}

const lines: { id: string; text: string }[] = JSON.parse(await readFile("scripts/video/narration.json", "utf8"));
await mkdir(out, { recursive: true });
let chars = 0;
for (const { id, text } of lines) {
  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}/with-timestamps?output_format=mp3_44100_128`, {
    method: "POST",
    headers: { "xi-api-key": key, "content-type": "application/json" },
    body: JSON.stringify({ text, model_id: model }),
  });
  if (!res.ok) throw new Error(`${id}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const body = (await res.json()) as { audio_base64: string; alignment: Alignment };
  const mp3 = join(out, `${id}.mp3`);
  await writeFile(mp3, Buffer.from(body.audio_base64, "base64"));
  execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", mp3, "-ar", "48000", "-ac", "2", join(out, `${id}.wav`)]);
  await rm(mp3);
  await writeFile(join(out, `${id}.align.json`), JSON.stringify(body.alignment));
  chars += text.length;
  console.log(id);
}
console.log(`${lines.length} lines · ${chars} characters`);
