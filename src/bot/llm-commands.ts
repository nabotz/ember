import type { Bot, Context } from "grammy";
import { decryptSecret, encryptSecret } from "../store/secret-box.js";
import { customBaseUrl, presetUrls, type LlmCredentials } from "../qa/llm/config.js";
import { ProviderError } from "../qa/llm/http.js";
import type { LlmSettingsDeps } from "../qa/llm/index.js";
import { validateLlmCredentials } from "../qa/llm/providers.js";
import { escapeHtml, formatPanel } from "./format.js";

const privateOnly = "Use this command in a private chat with Ember.";
const unavailable = "LLM setup is unavailable on this bot.";
export const llmUsage = "<code>/setllm &lt;preset&gt; &lt;model&gt; &lt;apiKey&gt;</code>";
const usage = [
  `Use ${llmUsage}`,
  "Presets · OpenAI, OpenRouter, DeepSeek, Anthropic",
  "Custom · <code>/setllm custom &lt;HTTPS base URL&gt; &lt;model&gt; &lt;apiKey&gt;</code>",
];

export function getChatLlmConfig(chatId: number, deps?: LlmSettingsDeps) {
  return deps?.store.get(String(chatId));
}

function reply(ctx: Context, ...lines: string[]) {
  return ctx.reply(formatPanel("LLM settings", lines), { parse_mode: "HTML" });
}

function parseCredentials(text: string): LlmCredentials | null {
  const [preset, ...args] = text.trim().split(/\s+/u);
  if (preset === "custom") {
    const [url, model, apiKey] = args;
    if (args.length !== 3 || !url || !model || !apiKey) return null;
    try {
      return { preset, baseUrl: customBaseUrl(url).href.replace(/\/+$/u, ""), model, apiKey };
    } catch {
      return null;
    }
  }
  const [model, apiKey] = args;
  if (!preset || !Object.hasOwn(presetUrls, preset) || args.length !== 2 || !model || !apiKey) return null;
  const name = preset as keyof typeof presetUrls;
  return { preset: name, baseUrl: presetUrls[name], model, apiKey };
}

export function registerLlmCommands(bot: Bot, deps?: LlmSettingsDeps): void {
  bot.command("setllm", async (ctx) => {
    const deleted = await bot.api.deleteMessage(ctx.chat.id, ctx.msg.message_id).catch(() => false);
    if (!deleted) await reply(ctx, "Delete the message containing your API key.");
    if (ctx.chat.type !== "private") return void await reply(ctx, privateOnly);
    if (!deps) return void await reply(ctx, unavailable);

    const credentials = parseCredentials(ctx.match);
    if (!credentials) return void await reply(ctx, ...usage);
    try {
      await validateLlmCredentials(credentials, deps.fetch);
    } catch (error) {
      await reply(ctx, error instanceof ProviderError && error.rejectedKey
        ? "The provider rejected the API key. Check the key and try /setllm again."
        : "I couldn't verify the provider and model. Check your settings and try /setllm again.");
      return;
    }

    const { apiKey, ...config } = credentials;
    await deps.store.set(String(ctx.chat.id), { ...config, keyBox: encryptSecret(apiKey, deps.secretKey) });
    await reply(ctx, "Your LLM is configured. Use /llm to check its status.");
  });

  bot.command("llm", async (ctx) => {
    if (ctx.chat.type !== "private") return void await reply(ctx, privateOnly);
    if (!deps) return void await reply(ctx, unavailable);
    const config = await getChatLlmConfig(ctx.chat.id, deps);
    if (!config) return void await reply(ctx, "No LLM is configured. Use /setllm to add your own API key.");

    let suffix: string;
    try {
      const key = decryptSecret(config.keyBox, deps.secretKey);
      suffix = key.length > 4 ? key.slice(-4) : "";
    } catch {
      await reply(ctx, "Your LLM key could not be read. Use /setllm to save it again.");
      return;
    }
    await reply(ctx, `Provider · ${escapeHtml(config.preset)}`, `Model · <code>${escapeHtml(config.model)}</code>`,
      `API key · <code>••••${escapeHtml(suffix)}</code>`);
  });

  bot.command("unsetllm", async (ctx) => {
    if (ctx.chat.type !== "private") return void await reply(ctx, privateOnly);
    if (!deps) return void await reply(ctx, unavailable);
    const removed = await deps.store.delete(String(ctx.chat.id));
    await reply(ctx, removed ? "Your LLM settings were removed." : "No LLM is configured.");
  });
}
