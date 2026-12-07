import { createHash } from "node:crypto";
import { Bot, GrammyError, InlineKeyboard, type Context } from "grammy";
import type { AlertSink, DemoControl, RiskService, WatchStore } from "../core/ports.js";
import type { AccountRisk } from "../core/types.js";
import type { QaEngine } from "../qa/index.js";
import type { LlmSettingsDeps } from "../qa/llm/index.js";
import { priceShockInput } from "../qa/tools.js";
import type { RadarEntry } from "../radar/radar.js";
import {
  findWatch,
  isWalletAddress,
  selectWallet,
  WalletSelectionError,
  type WalletSelection,
} from "../qa/wallets.js";
import {
  escapeHtml,
  formatAlert,
  formatCompactRisk,
  formatFunding,
  formatLiquidations,
  formatRadar,
  formatRiskCard,
  formatWallet,
  formatWhatIf,
} from "./format.js";
import { registerLlmCommands } from "./llm-commands.js";

export interface BotDeps {
  token: string;
  risk: RiskService;
  watches: WatchStore;
  demo: DemoControl;
  qa: QaEngine;
  llm?: LlmSettingsDeps;
  radar?: { top(n: number): Promise<RadarEntry[]> };
}

const html = { parse_mode: "HTML" } as const;
const watchUsage = "Use <code>/watch &lt;address&gt; [label]</code> with a public Solana wallet address.";
const shockUsage = "Use <code>/whatif SOL -10</code> to simulate a 10% drop. Enter a percent of −100 or higher.";
const walletAction = /^([rfsu]):(~[A-Za-z0-9_-]{12}|[1-9A-HJ-NP-Za-km-z]{32,44})(?::([A-Z0-9._-]+))?$/u;
const radarWatchAction = /^radar:watch:([1-5]):(\S+)$/u;
const callbackLimit = 64;

function watchRef(authority: string): string {
  return `~${createHash("sha256").update(authority).digest("base64url").slice(0, 12)}`;
}

function walletRef(wallet: WalletSelection): string {
  // A direct address still fits in Telegram callbacks for read-only lookups.
  return wallet.watched ? watchRef(wallet.authority) : wallet.authority;
}

function riskKeyboard(wallet: WalletSelection, risk: AccountRisk): InlineKeyboard {
  const ref = walletRef(wallet);
  const keyboard = new InlineKeyboard().text("Refresh", `r:${ref}`).text("Funding", `f:${ref}`).row();
  const symbol = risk.positions[0]?.symbol;
  if (symbol) {
    const shock = `s:${ref}:${symbol.toUpperCase()}`;
    const data = Buffer.byteLength(shock) <= callbackLimit && walletAction.test(shock) ? shock : `s:${ref}`;
    keyboard.text("What if −10%", data);
  }
  if (wallet.watched) keyboard.text("Unwatch", `u:${ref}`);
  return keyboard;
}

function sendCard(ctx: Context, wallet: WalletSelection, risk: AccountRisk, note?: string) {
  const card = formatRiskCard(risk, wallet.label);
  return ctx.reply(note ? `${card}\n\n${note}` : card, { ...html, reply_markup: riskKeyboard(wallet, risk) });
}

async function sendLines(ctx: Context, heading: string, lines: string[]) {
  let message = heading;
  for (const line of lines) {
    if (message.length + line.length + 1 > 4096) {
      await ctx.reply(message, html);
      message = heading;
    }
    message += `\n${line}`;
  }
  await ctx.reply(message, html);
}

function chatId(ctx: Context): number {
  // All registered handlers use chat messages or callbacks on those messages.
  return ctx.chatId!;
}

export function createBot({ token, risk, watches, demo, qa, llm, radar }: BotDeps): { bot: Bot; alertSink: AlertSink } {
  const bot = new Bot(token);

  bot.catch(({ ctx }) => console.error(`[ember] Failed to process Telegram update ${ctx.update.update_id}.`));
  bot.use(async (ctx, next) => {
    try {
      await next();
    } catch (error) {
      if (error instanceof GrammyError || ctx.chatId === undefined) throw error;
      const message = error instanceof WalletSelectionError ? error.message : "I couldn't load the requested data. Please try again in a moment.";
      await ctx.reply(escapeHtml(message), html);
    }
  });

  async function startDemo(ctx: Context) {
    const id = chatId(ctx);
    const authority = demo.start(id);
    const label = "Demo";
    await watches.add({ chatId: id, authority, label, demo: true, createdAt: Date.now() });
    await sendCard(ctx, { authority, label, watched: true }, await risk.getRisk(authority),
      "The demo is playing. Alerts will arrive over the next ~3 minutes.");
  }

  async function showFunding(ctx: Context, wallet: WalletSelection) {
    const summary = await risk.getFunding(wallet.authority);
    await ctx.reply(`${formatWallet(wallet)}\n${formatFunding(summary)}`, html);
  }

  async function unwatch(ctx: Context, wallet: WalletSelection) {
    const removed = await watches.remove(chatId(ctx), wallet.authority);
    await ctx.reply(`${removed ? "Stopped watching" : "Already unwatched"} ${formatWallet(wallet)}.`, html);
  }

  async function watchWallet(ctx: Context, authority: string, label?: string) {
    let account: AccountRisk;
    try {
      account = await risk.getRisk(authority);
    } catch {
      await ctx.reply("I couldn't load this wallet from Phoenix. Check the address or try again in a moment.", html);
      return;
    }
    await watches.add({ chatId: chatId(ctx), authority, label, demo: false, createdAt: Date.now() });
    await sendCard(ctx, { authority, label, watched: true }, account);
  }

  async function showRadar(ctx: Context) {
    if (!radar) {
      await ctx.reply("Liquidation radar is unavailable right now.", html);
      return;
    }
    const entries = await radar.top(5);
    const keyboard = new InlineKeyboard();
    entries.forEach(({ authority }, index) => {
      if (index > 0 && index % 2 === 0) keyboard.row();
      const rank = index + 1;
      keyboard.text(`👁 Watch #${rank}`, `radar:watch:${rank}:${authority}`);
    });
    if (entries.length) keyboard.row();
    keyboard.text("🔄 Refresh", "radar:refresh");
    await ctx.reply(formatRadar(entries), { ...html, reply_markup: keyboard });
  }

  bot.command("start", (ctx) => ctx.reply(
    "<b>Ember</b> watches liquidation risk and funding for Phoenix perps.\n\nRead-only. No wallet connect and no signing.",
    { ...html, reply_markup: new InlineKeyboard().text("Watch a wallet", "onboard:watch").row()
      .text("Try the demo", "onboard:demo").text("🔥 Liquidation radar", "onboard:radar") },
  ));

  bot.command("help", (ctx) => ctx.reply([
    "<b>Ember commands</b>",
    "<code>/watch &lt;address&gt; [label]</code> · Watch a public wallet",
    "<code>/unwatch &lt;address or label&gt;</code> · Remove a watch",
    "<code>/list</code> · Show watched wallets",
    "<code>/status [wallet]</code> · Check liquidation risk",
    "<code>/funding [wallet]</code> · See net funding and projection",
    "<code>/whatif SOL -10</code> · Simulate a 10% price drop",
    "<code>/liqs [wallet]</code> · See past liquidations",
    "<code>/demo</code> · Play a recorded scenario",
    "<code>/radar</code> · Find Phoenix wallets closest to liquidation",
    "<code>/setllm &lt;preset&gt; &lt;model&gt; &lt;apiKey&gt;</code> · Connect your own LLM in a private chat",
    "<code>/llm</code> · Show your LLM settings",
    "<code>/unsetllm</code> · Remove your LLM settings",
    "\nYou can also ask questions like “Which position is most at risk?”",
  ].join("\n"), html));

  bot.command("watch", async (ctx) => {
    const [, authority, labelText] = /^(\S+)(?:\s+([\s\S]+))?$/u.exec(ctx.match.trim()) ?? [];
    if (!authority || !isWalletAddress(authority)) {
      await ctx.reply(`Enter a valid base58 Solana address (32–44 characters).\n${watchUsage}`, html);
      return;
    }

    const label = labelText?.trim().replace(/\s+/gu, " ") || undefined;
    await watchWallet(ctx, authority, label);
  });

  bot.command("unwatch", async (ctx) => {
    const selector = ctx.match.trim();
    if (!selector) {
      await ctx.reply("Use <code>/unwatch &lt;address or label&gt;</code> or tap Unwatch on a risk card.", html);
      return;
    }
    const watch = findWatch(await watches.listByChat(chatId(ctx)), selector);
    if (!watch) throw new WalletSelectionError("I couldn't find that watch. Use /list to see your watches.");
    await unwatch(ctx, { ...watch, watched: true });
  });

  bot.command("list", async (ctx) => {
    const list = await watches.listByChat(chatId(ctx));
    if (!list.length) {
      await ctx.reply(`You're not watching any wallets yet.\n${watchUsage}`, html);
      return;
    }
    await sendLines(ctx, "<b>Watched wallets</b>", list.map((watch) => `• ${formatWallet(watch)}`));
  });

  bot.command("status", async (ctx) => {
    const selector = ctx.match.trim();
    const list = await watches.listByChat(chatId(ctx));
    if (!selector && list.length > 1) {
      const results = await Promise.allSettled(list.map(({ authority }) => risk.getRisk(authority)));
      const lines = list.map((watch, index) => {
        const result = results[index];
        return result?.status === "fulfilled"
          ? formatCompactRisk(result.value, watch.label)
          : `${formatWallet(watch)} · Risk data unavailable`;
      });
      await sendLines(ctx, "<b>Wallet status</b>", lines);
      return;
    }
    const wallet = selectWallet(list, selector);
    await sendCard(ctx, wallet, await risk.getRisk(wallet.authority));
  });

  bot.command("funding", async (ctx) => {
    const wallet = selectWallet(await watches.listByChat(chatId(ctx)), ctx.match.trim());
    await showFunding(ctx, wallet);
  });

  bot.command("whatif", async (ctx) => {
    const [symbol, percent, extra] = ctx.match.trim().split(/\s+/u);
    const value = percent?.replace("−", "-").replace(/%$/u, "") ?? "";
    const pct = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(value) ? Number(value) / 100 : NaN;
    const input = priceShockInput.safeParse({ symbol, pct });
    if (extra || !input.success) {
      await ctx.reply(shockUsage, html);
      return;
    }
    const wallet = selectWallet(await watches.listByChat(chatId(ctx)));
    const result = await risk.whatIf(wallet.authority, [{ symbol: input.data.symbol, pct: input.data.pct }]);
    await ctx.reply(`${formatWallet(wallet)}\n${formatWhatIf(result)}`, html);
  });

  bot.command("liqs", async (ctx) => {
    const wallet = selectWallet(await watches.listByChat(chatId(ctx)), ctx.match.trim());
    const history = await risk.getLiquidations(wallet.authority);
    await ctx.reply(`${formatWallet(wallet)}\n${formatLiquidations(history)}`, html);
  });

  bot.command("demo", startDemo);
  bot.command("radar", showRadar);

  bot.callbackQuery("onboard:watch", async (ctx) => {
    await ctx.answerCallbackQuery();
    await ctx.reply(watchUsage, html);
  });
  bot.callbackQuery("onboard:demo", async (ctx) => {
    await ctx.answerCallbackQuery();
    await startDemo(ctx);
  });
  bot.callbackQuery(["onboard:radar", "radar:refresh"], async (ctx) => {
    await ctx.answerCallbackQuery();
    await showRadar(ctx);
  });
  bot.callbackQuery(radarWatchAction, async (ctx) => {
    await ctx.answerCallbackQuery();
    const [, rank, authority] = ctx.match;
    if (ctx.chatId === undefined || !authority || !isWalletAddress(authority)) return;
    await watchWallet(ctx, authority, `Radar #${rank}`);
  });

  bot.callbackQuery(walletAction, async (ctx) => {
    await ctx.answerCallbackQuery();
    const [, action, ref, cardSymbol] = ctx.match;
    if (!ref || ctx.chatId === undefined) return;
    const list = await watches.listByChat(ctx.chatId);
    const watch = list.find((item) => item.authority === ref || watchRef(item.authority) === ref);
    if (!watch && !isWalletAddress(ref)) {
      await ctx.reply("This watch is no longer active. Use /list to see your watches.", html);
      return;
    }

    const wallet: WalletSelection = watch ? { ...watch, watched: true } : { authority: ref, watched: false };
    switch (action) {
      case "r":
        await sendCard(ctx, wallet, await risk.getRisk(wallet.authority));
        break;
      case "f":
        await showFunding(ctx, wallet);
        break;
      case "s": {
        const symbol = cardSymbol ?? (await risk.getRisk(wallet.authority)).positions[0]?.symbol;
        if (!symbol) {
          await ctx.reply("This wallet has no open positions to simulate.", html);
          break;
        }
        const result = await risk.whatIf(wallet.authority, [{ symbol, pct: -0.10 }]);
        await ctx.reply(`${formatWallet(wallet)}\n${formatWhatIf(result)}`, html);
        break;
      }
      case "u":
        await unwatch(ctx, wallet);
        break;
    }
  });

  registerLlmCommands(bot, llm);

  bot.on("message:text", async (ctx) => {
    const answer = await qa.answer({ chatId: chatId(ctx) }, ctx.message.text);
    await ctx.reply(escapeHtml(answer), html);
  });

  const alertSink: AlertSink = {
    async send(chatId, event) {
      const list = await watches.listByChat(chatId);
      const watch = list.find(({ authority }) => authority === event.authority);
      const ref = watch || !isWalletAddress(event.authority) ? watchRef(event.authority) : event.authority;
      try {
        await bot.api.sendMessage(chatId, formatAlert(event, watch?.label), {
          ...html, reply_markup: new InlineKeyboard().text("Refresh status", `r:${ref}`),
        });
      } catch (error) {
        if (!(error instanceof GrammyError) || error.error_code !== 403) throw error;
        console.warn(`[ember] Telegram chat ${chatId} refused an alert (403).`);
      }
    },
  };

  return { bot, alertSink };
}
