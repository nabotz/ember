import { createHash } from "node:crypto";
import { Bot, GrammyError, InlineKeyboard, InputFile, type Context } from "grammy";
import type {
  AlertSink, CardInput, CardRenderer, DemoControl, DigestSink, MarketService, RiskService, SettingsStore, WatchStore,
} from "../core/ports.js";
import { ALERT_LEVELS, type AccountRisk, type AlertEvent, type Digest, type PositionRisk } from "../core/types.js";
import type { QaEngine } from "../qa/index.js";
import type { LlmSettingsDeps } from "../qa/llm/index.js";
import { formatSafetyAction, needsSafetyAction } from "../qa/safety-reply.js";
import { priceShockInput } from "../qa/tools.js";
import type { RadarEntry } from "../radar/radar.js";
import {
  findWatch,
  isWalletAddress,
  selectWallet,
  shortAuthority,
  WalletSelectionError,
  type WalletSelection,
} from "../qa/wallets.js";
import { formatHelp } from "./commands.js";
import { createDigestSink } from "./digest.js";
import {
  escapeHtml,
  formatAlert,
  formatCompactRisk,
  formatFunding,
  formatFundingBoard,
  formatLiquidations,
  formatMarketFunding,
  formatPanel,
  formatRadar,
  formatRiskCaption,
  formatRiskCard,
  formatRiskGlossary,
  formatStress,
  formatWallet,
  formatWatchRow,
  formatWhatIf,
  formatWhatIfMenu,
  riskPositionLimit,
} from "./format.js";
import { registerLlmCommands } from "./llm-commands.js";
import { registerSettings } from "./settings.js";

export interface BotDeps {
  token: string;
  risk: RiskService;
  watches: WatchStore;
  demo: DemoControl;
  qa: QaEngine;
  llm?: LlmSettingsDeps;
  radar?: { top(n: number): Promise<RadarEntry[]> };
  cards?: CardRenderer;
  settings?: SettingsStore;
  markets?: MarketService;
  digest?: { preview(chatId: number): Promise<Digest> };
}

const html = { parse_mode: "HTML" } as const;
const watchUsage = "Use <code>/watch &lt;address&gt; [label]</code> with a public Solana wallet address.";
const watchPrompt = "Send the wallet address you trade on Phoenix with.";
const shockUsage = "Use <code>/whatif SOL -10</code> to simulate a 10% drop. Enter a percent of −100 or higher.";
const walletAction = /^([ofwtrahmgusvx0-3]):(~[A-Za-z0-9_-]{12}|[1-9A-HJ-NP-Za-km-z]{32,44})(?::(~[A-Za-z0-9_-]{12}|[A-Z0-9._-]+))?$/u;
const pasteWatchAction = /^paste:watch:([1-9A-HJ-NP-Za-km-z]{32,44})$/u;
const radarWatchAction = /^radar:watch:([1-5]):(\S+)$/u;
const callbackLimit = 64;
const walletsPerPage = 12;
const shockChoices = [
  { action: "0", label: "−5%", pct: -0.05 },
  { action: "1", label: "−10%", pct: -0.10 },
  { action: "2", label: "−20%", pct: -0.20 },
  { action: "3", label: "+10%", pct: 0.10 },
] as const;
type Tab = "o" | "f" | "w" | "t";

function watchRef(authority: string): string {
  return `~${createHash("sha256").update(authority).digest("base64url").slice(0, 12)}`;
}

function walletRef(wallet: WalletSelection): string {
  // A direct address still fits in Telegram callbacks for read-only lookups.
  return wallet.watched || !isWalletAddress(wallet.authority) ? watchRef(wallet.authority) : wallet.authority;
}

function riskKeyboard(wallet: WalletSelection, active: Tab, symbol?: string): InlineKeyboard {
  const ref = walletRef(wallet);
  const keyboard = new InlineKeyboard();
  if (active === "w") {
    if (symbol) {
      for (const { action, label } of shockChoices) {
        const data = `${action}:${ref}:${symbol.toUpperCase()}`;
        const fits = Buffer.byteLength(data) < callbackLimit && walletAction.test(data);
        keyboard.text(label, fits ? data : `${action}:${ref}:${watchRef(symbol)}`);
      }
      keyboard.row();
    }
    return keyboard.text("Back", `o:${ref}`);
  }
  const tab = (label: string, action: Tab) => active === action ? `· ${label} ·` : label;
  keyboard.text(tab("Overview", "o"), `o:${ref}`)
    .text(tab("Funding", "f"), `f:${ref}`)
    .text("What-if", `w:${ref}`)
    .text(tab("Stress", "t"), `t:${ref}`).row();
  return active === "t" ? keyboard.text("Back", `o:${ref}`) : keyboard.text("Refresh", `r:${ref}`).text("More", `m:${ref}`);
}

function moreKeyboard(wallet: WalletSelection): InlineKeyboard {
  const ref = walletRef(wallet);
  const keyboard = new InlineKeyboard().text("History", `h:${ref}`)
    .text("What do these numbers mean?", `g:${ref}`).row();
  if (wallet.watched) keyboard.text("Unwatch", `u:${ref}`);
  return keyboard.text("Back", `o:${ref}`);
}

function moreBack(wallet: WalletSelection): InlineKeyboard {
  return new InlineKeyboard().text("Back", `m:${walletRef(wallet)}`);
}

function hasPhoto(ctx: Context): boolean {
  const message = ctx.callbackQuery?.message;
  return message !== undefined && "photo" in message;
}

function editPanel(ctx: Context, text: string, keyboard?: InlineKeyboard) {
  const options = { ...html, reply_markup: keyboard };
  return hasPhoto(ctx)
    ? ctx.editMessageCaption({ ...options, caption: text })
    : ctx.editMessageText(text, options);
}

async function sendLines(ctx: Context, title: string, lines: string[], keyboard?: InlineKeyboard) {
  let page: string[] = [];
  let length = 0;
  for (const line of lines) {
    if (page.length === 14 || length + line.length > 4_000) {
      await ctx.reply(formatPanel(title, page), { ...html, reply_markup: keyboard });
      page = [];
      length = 0;
    }
    page.push(line);
    length += line.length + 1;
  }
  await ctx.reply(formatPanel(title, page), { ...html, reply_markup: keyboard });
}

function chatId(ctx: Context): number {
  // All registered handlers use chat messages or callbacks on those messages.
  return ctx.chatId!;
}

export function createBot({
  token, risk, watches, demo, qa, llm, radar, cards, settings, markets, digest,
}: BotDeps): { bot: Bot; alertSink: AlertSink; digestSink: DigestSink } {
  const bot = new Bot(token);
  const digestSink = createDigestSink(bot.api);
  let loggedCardFallback = false;

  bot.catch(({ ctx }) => console.error(`[ember] Failed to process Telegram update ${ctx.update.update_id}.`));
  bot.use(async (ctx, next) => {
    try {
      await next();
    } catch (error) {
      if (ctx.callbackQuery && error instanceof GrammyError && error.error_code === 400 &&
          /message is not modified/iu.test(error.description)) return;
      if (error instanceof GrammyError || ctx.chatId === undefined) throw error;
      const message = error instanceof WalletSelectionError ? error.message : "I couldn't load the requested data. Please try again in a moment.";
      await ctx.reply(formatPanel("Request", [escapeHtml(message)]), html);
    }
  });
  bot.on("callback_query", async (ctx, next) => {
    await ctx.answerCallbackQuery();
    await next();
  });

  async function priceHistory(authority: string, positions: readonly PositionRisk[], history: CardInput["history"] = {}) {
    const symbols = [...new Set(positions.map(({ symbol }) => symbol))].filter((symbol) => !Object.hasOwn(history, symbol));
    const paths = await Promise.all(symbols.map(async (symbol) => [symbol, await risk.getPriceHistory(authority, symbol)] as const));
    return { ...history, ...Object.fromEntries(paths) };
  }

  async function renderCard(input: CardInput): Promise<InputFile | undefined> {
    if (cards) {
      try {
        return new InputFile(await cards.riskCard(input), "ember-risk.png");
      } catch {
        // PNG rendering is optional for every command and alert.
      }
    }
    if (!loggedCardFallback) {
      console.warn(`[ember] ${cards ? "Risk card render failed" : "Risk card renderer not configured"}. Using text cards.`);
      loggedCardFallback = true;
    }
  }

  async function safetyAction(account: AccountRisk): Promise<string | undefined> {
    if (!needsSafetyAction(account.level)) return;
    try {
      const { safety } = await risk.analyze(account.authority);
      return safety ? formatSafetyAction(safety) : undefined;
    } catch {
      // The overview still works when analysis data is unavailable.
    }
  }

  async function showOverview(
    ctx: Context, wallet: WalletSelection, account: AccountRisk, mode: "send" | "open" | "refresh" = "send", note?: string,
  ) {
    const keyboard = riskKeyboard(wallet, "o");
    const [prefs, action] = await Promise.all([settings?.get(chatId(ctx)), safetyAction(account)]);
    const mutedUntil = prefs?.mutedUntil;
    const caption = formatRiskCaption(account, wallet.label, note, undefined, mutedUntil, action);
    if (mode === "open" && hasPhoto(ctx)) return editPanel(ctx, caption, keyboard);

    const history = cards ? await priceHistory(wallet.authority, account.positions.slice(0, 1)) : {};
    const photo = await renderCard({ risk: account, label: wallet.label, history, demo: demo.isDemo(wallet.authority) });
    if (photo) {
      if (mode === "send") return ctx.replyWithPhoto(photo, { ...html, caption, reply_markup: keyboard });
      return ctx.editMessageMedia({ type: "photo", media: photo, caption, ...html }, { reply_markup: keyboard });
    }
    const paths = await priceHistory(wallet.authority, account.positions.slice(0, riskPositionLimit), history);
    const text = formatRiskCard(account, wallet.label, paths, hasPhoto(ctx) ? "Chart from prior refresh" : note, mutedUntil, action);
    if (mode === "send") return ctx.reply(text, { ...html, reply_markup: keyboard });
    return editPanel(ctx, text, keyboard);
  }

  async function startDemo(ctx: Context) {
    const id = chatId(ctx);
    const authority = demo.start(id);
    const label = "Demo";
    await watches.add({ chatId: id, authority, label, demo: true, createdAt: Date.now() });
    await showOverview(ctx, { authority, label, watched: true }, await risk.getRisk(authority), "send",
      "Demo running · alerts over ~3 min");
  }

  async function showFunding(ctx: Context, wallet: WalletSelection) {
    const summary = await risk.getFunding(wallet.authority);
    await ctx.reply(formatFunding(wallet, summary), { ...html, reply_markup: riskKeyboard(wallet, "f") });
  }

  async function showStress(ctx: Context, wallet: WalletSelection, edit = false) {
    const analysis = await risk.analyze(wallet.authority);
    const text = formatStress(analysis, wallet.label, hasPhoto(ctx));
    const keyboard = riskKeyboard(wallet, "t");
    if (edit) await editPanel(ctx, text, keyboard);
    else await ctx.reply(text, { ...html, reply_markup: keyboard });
  }

  async function unwatch(ctx: Context, wallet: WalletSelection) {
    const removed = await watches.remove(chatId(ctx), wallet.authority);
    const text = formatPanel("Watches", [`${removed ? "Stopped watching" : "Already unwatched"} ${formatWallet(wallet)}`]);
    if (ctx.callbackQuery) await editPanel(ctx, text);
    else await ctx.reply(text, html);
  }

  async function watchWallet(ctx: Context, authority: string, label?: string, mode: "send" | "open" = "send") {
    let account: AccountRisk;
    try {
      account = await risk.getRisk(authority);
    } catch {
      const text = formatPanel("Watch", ["Wallet data unavailable. Check the address and retry."]);
      if (mode === "open") await editPanel(ctx, text);
      else await ctx.reply(text, html);
      return;
    }
    await watches.add({ chatId: chatId(ctx), authority, label, demo: false, createdAt: Date.now() });
    await showOverview(ctx, { authority, label, watched: true }, account, mode);
  }

  async function showRadar(ctx: Context, edit = false) {
    const entries = radar ? (await radar.top(5)).slice(0, 5) : [];
    const keyboard = new InlineKeyboard();
    entries.forEach(({ authority }, index) => {
      if (index > 0 && index % 2 === 0) keyboard.row();
      const rank = index + 1;
      keyboard.text(`Watch #${rank}`, `radar:watch:${rank}:${authority}`);
    });
    if (radar) {
      if (entries.length) keyboard.row();
      keyboard.text("Refresh", "radar:refresh");
    }
    const text = radar ? formatRadar(entries) : formatPanel("Radar", ["Liquidation radar unavailable."]);
    if (edit) await editPanel(ctx, text, keyboard);
    else await ctx.reply(text, { ...html, reply_markup: keyboard });
  }

  async function walletRows(list: Pick<WalletSelection, "authority" | "label">[], showDistance: boolean): Promise<string[]> {
    const results = await Promise.allSettled(list.map(({ authority }) => risk.getRisk(authority, { funding: false })));
    return list.map((wallet, index) => {
      const result = results[index];
      return formatWatchRow(wallet, result?.status === "fulfilled" ? result.value : undefined, showDistance);
    });
  }

  async function showHome(ctx: Context) {
    const list = await watches.listByChat(chatId(ctx));
    const keyboard = new InlineKeyboard();
    if (!list.length) {
      keyboard.text("Try the demo", "onboard:demo").text("Liquidation radar", "onboard:radar")
        .row().text("Watch a wallet", "onboard:watch");
      await ctx.reply([
        "Ember watches a Phoenix perps wallet and warns you before liquidation.",
        "Read-only: no wallet connect, no signing.",
        "Paste a wallet address to start, or try the demo.",
      ].join("\n"), {
        ...html, reply_markup: keyboard,
      });
      return;
    }
    keyboard.text("Positions", "home:positions").text("Radar", "home:radar").text("Settings", "home:settings");
    const lines = await walletRows(list, true);
    await sendLines(ctx, "Home", lines, keyboard);
  }

  async function showWallets(ctx: Context, page = 0, edit = false) {
    const list = await watches.listByChat(chatId(ctx));
    const lastPage = Math.max(0, Math.ceil(list.length / walletsPerPage) - 1);
    const selected = Math.min(page, lastPage);
    const start = selected * walletsPerPage;
    const wallets = list.slice(start, start + walletsPerPage);
    const keyboard = new InlineKeyboard();
    const lines = await walletRows(wallets, false);
    wallets.forEach(({ authority }, index) => {
      if (index > 0) keyboard.row();
      const ref = watchRef(authority);
      keyboard.text("View", `v:${ref}`).text("Remove", `x:${ref}:${selected}`);
    });
    if (lastPage > 0) keyboard.row();
    if (selected > 0) keyboard.text("Previous", `wallets:${selected - 1}`);
    if (selected < lastPage) keyboard.text("Next", `wallets:${selected + 1}`);
    const title = lastPage > 0 ? `Wallets · ${selected + 1}/${lastPage + 1}` : "Wallets";
    const text = formatPanel(title, lines.length ? lines : ["No watched wallets.", watchUsage]);
    if (edit) await editPanel(ctx, text, keyboard);
    else await ctx.reply(text, { ...html, reply_markup: keyboard });
  }

  bot.command(["start", "home"], showHome);
  bot.command("help", (ctx) => ctx.reply(formatHelp(), html));

  bot.command("watch", async (ctx) => {
    const [, authority, labelText] = /^(\S+)(?:\s+([\s\S]+))?$/u.exec(ctx.match.trim()) ?? [];
    if (!authority || !isWalletAddress(authority)) {
      await ctx.reply("That doesn't look like a Solana address. Paste the wallet address you trade with.", html);
      return;
    }

    const label = labelText?.trim().replace(/\s+/gu, " ") || undefined;
    await watchWallet(ctx, authority, label);
  });

  bot.command("unwatch", async (ctx) => {
    const selector = ctx.match.trim();
    if (!selector) {
      await ctx.reply(formatPanel("Watches", ["Use <code>/unwatch &lt;address or label&gt;</code> or tap Unwatch on a risk card."]), html);
      return;
    }
    const watch = findWatch(await watches.listByChat(chatId(ctx)), selector);
    if (!watch) throw new WalletSelectionError("I couldn't find that watch. Use /wallets to see your watches.");
    await unwatch(ctx, { ...watch, watched: true });
  });

  bot.command(["wallets", "list"], (ctx) => showWallets(ctx));

  async function showPositions(ctx: Context, selector = "") {
    const list = await watches.listByChat(chatId(ctx));
    if (!selector && list.length > 1) {
      const results = await Promise.allSettled(list.map(({ authority }) => risk.getRisk(authority)));
      let overview: { wallet: WalletSelection; account: AccountRisk } | undefined;
      const lines = list.map((watch, index) => {
        const result = results[index];
        if (result?.status !== "fulfilled") return `${formatWallet(watch)} · Risk data unavailable`;
        const account = result.value;
        if (!overview || ALERT_LEVELS.indexOf(account.level) > ALERT_LEVELS.indexOf(overview.account.level)) {
          overview = { wallet: { ...watch, watched: true }, account };
        }
        return formatCompactRisk(account, watch.label);
      });
      await sendLines(ctx, "Wallet status", lines);
      if (overview) await showOverview(ctx, overview.wallet, overview.account);
      return;
    }
    const wallet = selectWallet(list, selector);
    await showOverview(ctx, wallet, await risk.getRisk(wallet.authority));
  }

  bot.command(["positions", "status"], (ctx) => showPositions(ctx, ctx.match.trim()));
  bot.command("funding", async (ctx) => {
    const symbol = ctx.match.trim().toUpperCase();
    if (!symbol) {
      await showFunding(ctx, selectWallet(await watches.listByChat(chatId(ctx))));
      return;
    }
    if (!markets) {
      await ctx.reply(formatPanel("Funding", ["Market rates unavailable."]), html);
      return;
    }
    const market = /\s/u.test(symbol) ? null : await markets.funding(symbol);
    await ctx.reply(market ? formatMarketFunding(market) : formatPanel("Funding", ["Unknown market. Use /rates."]), html);
  });

  bot.command("rates", async (ctx) => {
    const text = markets ? formatFundingBoard(await markets.fundingBoard()) : formatPanel("Funding rates", ["Market rates unavailable."]);
    await ctx.reply(text, html);
  });

  bot.command("whatif", async (ctx) => {
    const [symbol, percent, extra] = ctx.match.trim().split(/\s+/u);
    const value = percent?.replace("−", "-").replace(/%$/u, "") ?? "";
    const pct = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(value) ? Number(value) / 100 : NaN;
    const input = priceShockInput.safeParse({ symbol, pct });
    if (extra || !input.success) {
      await ctx.reply(formatPanel("What-if", [shockUsage]), html);
      return;
    }
    const wallet = selectWallet(await watches.listByChat(chatId(ctx)));
    const result = await risk.whatIf(wallet.authority, [{ symbol: input.data.symbol, pct: input.data.pct }]);
    await ctx.reply(formatWhatIf(result, wallet.label), {
      ...html, reply_markup: riskKeyboard(wallet, "w", result.before.positions[0]?.symbol),
    });
  });

  bot.command("stress", async (ctx) => {
    const wallet = selectWallet(await watches.listByChat(chatId(ctx)), ctx.match.trim());
    await showStress(ctx, wallet);
  });

  bot.command("liqs", async (ctx) => {
    const wallet = selectWallet(await watches.listByChat(chatId(ctx)), ctx.match.trim());
    const history = await risk.getLiquidations(wallet.authority);
    await ctx.reply(formatLiquidations(wallet, history), { ...html, reply_markup: moreBack(wallet) });
  });

  bot.command("demo", startDemo);
  bot.command("radar", (ctx) => showRadar(ctx));

  bot.callbackQuery("onboard:watch", (ctx) => ctx.reply(watchPrompt, html));
  bot.callbackQuery("onboard:demo", startDemo);
  bot.callbackQuery("onboard:radar", (ctx) => showRadar(ctx));
  bot.callbackQuery("radar:refresh", (ctx) => showRadar(ctx, true));
  bot.callbackQuery("home:positions", (ctx) => showPositions(ctx));
  bot.callbackQuery("home:radar", (ctx) => showRadar(ctx));
  bot.callbackQuery(pasteWatchAction, async (ctx) => {
    const authority = ctx.match[1];
    if (ctx.chatId !== undefined && authority) await watchWallet(ctx, authority, undefined, "open");
  });
  bot.callbackQuery("paste:cancel", (ctx) => editPanel(ctx, "Watch canceled."));
  bot.callbackQuery(/^wallets:(\d+)$/u, (ctx) => showWallets(ctx, Number(ctx.match[1]), true));
  bot.callbackQuery(radarWatchAction, async (ctx) => {
    const [, rank, authority] = ctx.match;
    if (ctx.chatId === undefined || !authority || !isWalletAddress(authority)) return;
    await watchWallet(ctx, authority, `Radar #${rank}`);
  });

  bot.callbackQuery(walletAction, async (ctx) => {
    const [, action, ref, cardSymbol] = ctx.match;
    if (!ref || ctx.chatId === undefined) return;
    const list = await watches.listByChat(ctx.chatId);
    const watch = list.find((item) => item.authority === ref || watchRef(item.authority) === ref);
    if (action === "x") {
      if (watch) await watches.remove(ctx.chatId, watch.authority);
      await showWallets(ctx, /^\d+$/u.test(cardSymbol ?? "") ? Number(cardSymbol) : 0, true);
      return;
    }
    if (!watch && !isWalletAddress(ref)) {
      await editPanel(ctx, formatPanel("Watches", ["This watch is no longer active. Use /wallets to see your watches."]));
      return;
    }

    const wallet: WalletSelection = watch ? { ...watch, watched: true } : { authority: ref, watched: false };
    switch (action) {
      case "r":
      case "v":
      case "o":
        await showOverview(ctx, wallet, await risk.getRisk(wallet.authority), action === "r" ? "refresh" : "open");
        break;
      case "f": {
        const summary = await risk.getFunding(wallet.authority);
        await editPanel(ctx, formatFunding(wallet, summary), riskKeyboard(wallet, "f"));
        break;
      }
      case "w": {
        const position = (await risk.getRisk(wallet.authority)).positions[0];
        await editPanel(ctx, formatWhatIfMenu(wallet, position), riskKeyboard(wallet, "w", position?.symbol));
        break;
      }
      case "a":
        // Previously sent wallet cards can still open the standalone radar.
        await showRadar(ctx);
        break;
      case "m":
        await editPanel(ctx, formatPanel("More", [formatWallet(wallet)]), moreKeyboard(wallet));
        break;
      case "g":
        await editPanel(ctx, formatRiskGlossary(), moreBack(wallet));
        break;
      case "t":
        await showStress(ctx, wallet, true);
        break;
      case "h": {
        const history = await risk.getLiquidations(wallet.authority);
        await editPanel(ctx, formatLiquidations(wallet, history), moreBack(wallet));
        break;
      }
      case "u":
        await unwatch(ctx, wallet);
        break;
      default: {
        // Older cards used "s" for a fixed 10% drop.
        const pct = action === "s" ? -0.10 : shockChoices.find((choice) => choice.action === action)?.pct;
        if (pct === undefined) return;
        let symbol = cardSymbol;
        if (!symbol || symbol.startsWith("~")) {
          const positions = (await risk.getRisk(wallet.authority)).positions;
          symbol = symbol ? positions.find((position) => watchRef(position.symbol) === cardSymbol)?.symbol : positions[0]?.symbol;
          if (!symbol) {
            await editPanel(ctx, formatWhatIfMenu(wallet, positions[0]), riskKeyboard(wallet, "w", positions[0]?.symbol));
            return;
          }
        }
        const result = await risk.whatIf(wallet.authority, [{ symbol, pct }]);
        await editPanel(ctx, formatWhatIf(result, wallet.label), riskKeyboard(wallet, "w", symbol));
      }
    }
  });

  registerSettings(bot, { settings, digest, digestSink, llm });
  registerLlmCommands(bot, llm);

  bot.on("message:text", async (ctx) => {
    const text = ctx.message.text;
    const address = text.trim();
    if (isWalletAddress(address)) {
      const keyboard = new InlineKeyboard().text("Watch", `paste:watch:${address}`).text("Cancel", "paste:cancel");
      await ctx.reply(`Watch <code>${shortAuthority(address)}</code>?`, { ...html, reply_markup: keyboard });
      return;
    }
    const answer = await qa.answer({ chatId: chatId(ctx) }, text);
    const lines = answer.split("\n").flatMap((line) => line.match(/.{1,650}/gu) ?? [line]);
    await sendLines(ctx, "Q&A", lines.map(escapeHtml));
  });

  const alertSink: AlertSink = {
    async send(chatId, event) {
      const list = await watches.listByChat(chatId);
      const watch = list.find(({ authority }) => authority === event.authority);
      const wallet = { authority: event.authority, label: watch?.label, watched: watch !== undefined };
      const options = { ...html, reply_markup: riskKeyboard(wallet, "o") };
      try {
        const [photo, action] = await Promise.all([alertPhoto(event, wallet.label), safetyAction(event.risk)]);
        if (photo) {
          await bot.api.sendPhoto(chatId, photo, {
            ...options, caption: formatRiskCaption(event.risk, wallet.label, undefined, event, undefined, action),
          });
        } else {
          await bot.api.sendMessage(chatId, formatAlert(event, wallet.label, action), options);
        }
      } catch (error) {
        if (!(error instanceof GrammyError) || error.error_code !== 403) throw error;
        console.warn(`[ember] Telegram chat ${chatId} refused an alert (403).`);
      }
    },
  };

  async function alertPhoto(event: AlertEvent, label?: string) {
    if (event.kind !== "liquidated" && !(event.kind === "level_up" && (event.level === "danger" || event.level === "critical"))) return;
    const history = cards ? await priceHistory(event.authority, event.risk.positions.slice(0, 1)) : {};
    return renderCard({ risk: event.risk, label, history, alert: event, demo: demo.isDemo(event.authority) });
  }

  return { bot, alertSink, digestSink };
}
