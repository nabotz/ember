import { InlineKeyboard, type Bot, type Context } from "grammy";
import type { DigestSink, SettingsStore } from "../core/ports.js";
import type { ChatSettings, Digest } from "../core/types.js";
import type { LlmSettingsDeps } from "../qa/llm/index.js";
import { formatPanel, mutedUntilText } from "./format.js";
import { getChatLlmConfig, llmUsage } from "./llm-commands.js";

const html = { parse_mode: "HTML" } as const;
const allowedHours = [0, 1, 6, 12, 18] as const;
type Panel = "mute" | "settings";

function hourLabel(hour: number): string {
  return String(hour).padStart(2, "0");
}

function digestHour(hour: number | null): string {
  return hour === null ? "Off" : `${hourLabel(hour)}:00 UTC (${hourLabel((hour + 7) % 24)}:00 WIB)`;
}

function addMuteButtons(keyboard: InlineKeyboard, panel: Panel): void {
  for (const hours of [1, 8, 24]) keyboard.text(`${hours}h`, `prefs:${panel}:${hours}`);
  keyboard.text("Unmute", `prefs:${panel}:0`);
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
    const alerts = prefs ? (mutedUntilText(prefs.mutedUntil) ?? "Alerts on") : "Alert controls unavailable";
    const keyboard = new InlineKeyboard();
    if (prefs) addMuteButtons(keyboard, panel);
    const lines = ["<b>Alerts</b>", alerts];
    if (panel === "settings") {
      const config = await getChatLlmConfig(ctx.chatId, llm);
      const aiStatus = llm ? (config ? "BYOK key set" : "BYOK key not set") : "BYOK unavailable";
      lines.push("", "<b>Daily digest</b>", prefs ? digestHour(prefs.digestHourUtc) : "Digest scheduling unavailable",
        "", "<b>AI answers</b>", aiStatus, llmUsage);
      if (prefs) {
        keyboard.row().text("Off", "prefs:digest:off");
        for (const hour of allowedHours) keyboard.text(hourLabel(hour), `prefs:digest:${hourLabel(hour)}`);
      }
      if (digest) {
        if (prefs) keyboard.row();
        keyboard.text("Send sample now", "prefs:sample");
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

  bot.callbackQuery(/^prefs:digest:(off|00|01|06|12|18)$/u, async (ctx) => {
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
