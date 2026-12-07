import { InlineKeyboard, type Bot, type Context } from "grammy";
import type { DigestSink, SettingsStore } from "../core/ports.js";
import type { ChatSettings, Digest } from "../core/types.js";
import type { LlmSettingsDeps } from "../qa/llm/index.js";
import { escapeHtml, formatPanel } from "./format.js";
import { getChatLlmConfig } from "./llm-commands.js";

const html = { parse_mode: "HTML" } as const;
const allowedHours = [0, 1, 5, 12] as const;
type Panel = "mute" | "settings";

function hourLabel(hour: number): string {
  return String(hour).padStart(2, "0");
}

function wibTime(hour: number, minute = 0): string {
  return `${hourLabel((hour + 7) % 24)}:${hourLabel(minute)} WIB`;
}

function digestHour(hour: number | null): string {
  return hour === null ? "off" : `${wibTime(hour)} (${hourLabel(hour)}:00 UTC)`;
}

function active(label: string, selected: boolean): string {
  return selected ? `· ${label} ·` : label;
}

export function registerSettings(bot: Bot, deps: {
  settings?: SettingsStore;
  llm?: LlmSettingsDeps;
  digest?: { preview(chatId: number): Promise<Digest> };
  digestSink: DigestSink;
}): void {
  const { settings, llm, digest, digestSink } = deps;

  async function show(ctx: Context, panel: Panel, updated?: ChatSettings) {
    if (ctx.chatId === undefined) return;
    const prefs = updated ?? await settings?.get(ctx.chatId);
    const muted = prefs !== undefined && prefs.mutedUntil > Date.now();
    const until = muted ? new Date(prefs.mutedUntil) : undefined;
    const alerts = until
      ? `muted until ${until.toISOString().slice(11, 16)} UTC (${wibTime(until.getUTCHours(), until.getUTCMinutes())})`
      : prefs ? "on" : "controls unavailable";
    const keyboard = new InlineKeyboard();
    if (muted) keyboard.text("Unmute", `prefs:${panel}:0`);
    else if (prefs) {
      for (const hours of [1, 8, 24]) keyboard.text(`Mute ${hours}h`, `prefs:${panel}:${hours}`);
    }
    const lines = [`Alerts: ${alerts}`];
    if (panel === "settings") {
      const config = await getChatLlmConfig(ctx.chatId, llm);
      const aiStatus = config ? `${escapeHtml(config.preset)} · ${escapeHtml(config.model)}`
        : llm ? "not set" : "not available on this server";
      lines.push(`Daily digest: ${prefs ? digestHour(prefs.digestHourUtc) : "unavailable"}`, `Own AI key: ${aiStatus}`);
      if (prefs) {
        keyboard.row().text(active("Digest off", prefs.digestHourUtc === null), "prefs:digest:off");
        for (const hour of allowedHours) {
          keyboard.text(active(wibTime(hour), prefs.digestHourUtc === hour), `prefs:digest:${hourLabel(hour)}`);
        }
      }
      if (digest) {
        if (prefs) keyboard.row();
        keyboard.text("Send sample digest", "prefs:sample");
      }
    }
    const text = formatPanel(panel === "settings" ? "Settings" : "Mute", lines);
    const options = { ...html, reply_markup: keyboard };
    if (ctx.callbackQuery) await ctx.editMessageText(text, options);
    else await ctx.reply(text, options);
  }

  bot.command("mute", (ctx) => show(ctx, "mute"));
  bot.command("settings", (ctx) => show(ctx, "settings"));
  bot.callbackQuery("home:settings", (ctx) => show(ctx, "settings"));

  bot.callbackQuery(/^prefs:(mute|settings):(0|1|8|24)$/u, async (ctx) => {
    if (ctx.chatId === undefined) return;
    const panel = ctx.match[1] === "mute" ? "mute" : "settings";
    const hours = Number(ctx.match[2]);
    const prefs = await settings?.update(ctx.chatId, { mutedUntil: hours ? Date.now() + hours * 3_600_000 : 0 });
    await show(ctx, panel, prefs);
  });

  bot.callbackQuery(/^prefs:digest:(off|00|01|05|12)$/u, async (ctx) => {
    if (ctx.chatId === undefined) return;
    const hour = ctx.match[1];
    const prefs = await settings?.update(ctx.chatId, { digestHourUtc: hour === "off" ? null : Number(hour) });
    await show(ctx, "settings", prefs);
  });

  bot.callbackQuery("prefs:sample", async (ctx) => {
    if (ctx.chatId === undefined) return;
    if (digest) await digestSink.sendDigest(await digest.preview(ctx.chatId));
    else await ctx.reply(formatPanel("Daily digest", ["Digest preview unavailable."]), html);
  });
}
