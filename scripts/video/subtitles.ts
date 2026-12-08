// Subtitle cues from per-character narration timing, written as ASS (burned in) and SRT (YouTube CC).
export interface Alignment {
  characters: string[];
  character_start_times_seconds: number[];
  character_end_times_seconds: number[];
}

export interface Cue {
  start: number;
  end: number;
  text: string;
}

const MAX_CHARS = 64; // wraps to at most two lines in the subtitle area

/** Splits one narration line into cues at sentence ends, long-clause commas, or the length limit. */
export function cuesFromAlignment(a: Alignment, offset: number): Cue[] {
  const words: { text: string; start: number; end: number }[] = [];
  let cur = "";
  let start = 0;
  a.characters.forEach((ch, i) => {
    if (ch === " " || ch === "\n") {
      if (cur) words.push({ text: cur, start, end: a.character_end_times_seconds[i - 1]! });
      cur = "";
      return;
    }
    if (!cur) start = a.character_start_times_seconds[i]!;
    cur += ch;
  });
  if (cur) words.push({ text: cur, start, end: a.character_end_times_seconds.at(-1)! });

  const cues: Cue[] = [];
  let group: typeof words = [];
  const flush = () => {
    if (!group.length) return;
    cues.push({ start: offset + group[0]!.start, end: offset + group.at(-1)!.end + 0.25, text: group.map((w) => w.text).join(" ") });
    group = [];
  };
  for (const w of words) {
    const length = group.map((g) => g.text).join(" ").length;
    if (group.length && length + 1 + w.text.length > MAX_CHARS) flush();
    group.push(w);
    const len = group.map((g) => g.text).join(" ").length;
    if (/[.!?]$/.test(w.text) && len >= 12) flush();
    else if (/[,:;]$/.test(w.text) && len >= 36) flush();
  }
  flush();
  // Never overlap the next cue.
  for (let i = 0; i < cues.length - 1; i++) cues[i]!.end = Math.min(cues[i]!.end, cues[i + 1]!.start - 0.02);
  return cues;
}

const pad = (n: number, w = 2) => String(Math.floor(n)).padStart(w, "0");

function srtTime(t: number): string {
  const ms = Math.round(t * 1000);
  return `${pad(ms / 3_600_000)}:${pad((ms / 60_000) % 60)}:${pad((ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

function assTime(t: number): string {
  const cs = Math.round(t * 100);
  return `${Math.floor(cs / 360_000)}:${pad((cs / 6000) % 60)}:${pad((cs / 100) % 60)}.${pad(cs % 100)}`;
}

export function toSrt(cues: Cue[]): string {
  return cues.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`).join("\n");
}

/** Bottom of the right half (under the caption panel), white text on a translucent dark box. */
export function toAss(cues: Cue[]): string {
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: 1920
PlayResY: 1080
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Sub,Inter SemiBold,42,&H00F7F5F4,&H00F7F5F4,&H400C0B0B,&H400C0B0B,0,0,0,0,100,100,0,0,3,10,0,2,1000,80,64,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const esc = (s: string) => s.replace(/\{/g, "(").replace(/\}/g, ")");
  return header + cues.map((c) => `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Sub,,0,0,0,,${esc(c.text)}`).join("\n") + "\n";
}
