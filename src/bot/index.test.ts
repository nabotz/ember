import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InputFile } from "grammy";
import type { InlineKeyboardMarkup, User } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CHAT_SETTINGS } from "../core/ports.js";
import type { AlertEvent, ChatSettings, Digest, MarketFunding } from "../core/types.js";
import type { LlmConfig, LlmSettingsDeps } from "../qa/llm/index.js";
import type { RadarEntry } from "../radar/radar.js";
import { JsonKvStore } from "../store/json-kv-store.js";
import { decryptSecret } from "../store/secret-box.js";
import { BOT_COMMANDS } from "./commands.js";
import { formatStress } from "./format.js";
import { createBot, type BotDeps } from "./index.js";
import { criticalRisk, dangerRisk, FakeDemoControl, FakeRiskService, MemoryWatchStore, okRisk } from "./fakes.js";

type SentMessage = {
  text: string;
  parse_mode?: string;
  reply_markup?: InlineKeyboardMarkup;
  method: string;
  messageId: number;
  hasPhoto: boolean;
  upload?: InputFile;
};

function setup(
  llm?: LlmSettingsDeps, radar?: BotDeps["radar"], cards?: BotDeps["cards"],
  extra?: Pick<BotDeps, "settings" | "markets" | "digest">,
) {
  const risk = new FakeRiskService();
  const watches = new MemoryWatchStore();
  const demo = new FakeDemoControl();
  const qa = { answer: vi.fn().mockResolvedValue("Status <unsafe> & ready") };
  const { bot, alertSink, digestSink } = createBot({ token: "123:test-token", risk, watches, demo, qa, llm, radar, cards, ...extra });
  bot.botInfo = {
    id: 123, is_bot: true, first_name: "ember", username: "ember_test_bot",
    can_join_groups: false, can_read_all_group_messages: false, supports_guest_queries: false,
    supports_inline_queries: false, needs_inline_query_location: false, can_connect_to_business: false,
    has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    has_topic_sidebar: false, can_manage_bots: false, supports_join_request_queries: false,
  };

  let updateId = 0;
  let telegramError: { error_code: number; description: string } | undefined;
  const sent: SentMessage[] = [];
  const answerCallback = vi.fn();
  const deleteMessage = vi.fn<() => boolean>().mockReturnValue(true);
  bot.api.config.use(async (_previous, method, payload) => {
    if (method === "answerCallbackQuery") {
      answerCallback(payload);
      return { ok: true, result: true as never };
    }
    if (method === "deleteMessage") return { ok: true, result: deleteMessage() as never };
    if (!["sendMessage", "sendPhoto", "editMessageText", "editMessageCaption", "editMessageMedia"].includes(method)) {
      throw new Error(`Unexpected API call ${method}`);
    }
    if (telegramError) return { ok: false, ...telegramError };
    const message = payload as {
      text?: string; caption?: string; parse_mode?: string; reply_markup?: InlineKeyboardMarkup;
      message_id?: number; photo?: InputFile; media?: { caption?: string; parse_mode?: string; media: InputFile };
    };
    sent.push({
      text: message.text ?? message.caption ?? message.media?.caption ?? "",
      parse_mode: message.parse_mode ?? message.media?.parse_mode,
      reply_markup: message.reply_markup,
      method,
      messageId: message.message_id ?? updateId,
      hasPhoto: ["sendPhoto", "editMessageCaption", "editMessageMedia"].includes(method),
      upload: message.photo ?? message.media?.media,
    });
    return { ok: true, result: undefined as never };
  });

  function message(userId: number, from?: User) {
    return {
      message_id: updateId,
      date: 1,
      chat: { id: userId, type: "private" as const, first_name: "Trader" },
      from: from ?? { id: userId, is_bot: false, first_name: "Trader" },
    };
  }

  async function say(text: string, userId = 42, group = false) {
    const token = /^\/\S+/u.exec(text)?.[0];
    await bot.handleUpdate({
      update_id: ++updateId,
      message: {
        ...message(userId), text,
        ...(group && { chat: { id: -10042, type: "supergroup" as const, title: "Traders" } }),
        entities: token ? [{ type: "bot_command", offset: 0, length: token.length }] : undefined,
      },
    });
    return latest();
  }

  async function click(data: string, source = latest(), userId = 42) {
    const previous = answerCallback.mock.calls.length;
    await bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId), data, chat_instance: String(userId),
        from: { id: userId, is_bot: false, first_name: "Trader" },
        message: {
          ...message(userId, bot.botInfo), message_id: source.messageId,
          ...(source.hasPhoto
            ? { photo: [{ file_id: "risk.png", file_unique_id: "risk", width: 600, height: 900 }], caption: source.text }
            : { text: source.text }),
        },
      },
    });
    expect(answerCallback.mock.calls).toHaveLength(previous + 1);
    expect(answerCallback).toHaveBeenLastCalledWith({ callback_query_id: String(updateId) });
    return latest();
  }

  function latest() {
    const last = sent.at(-1);
    if (!last) throw new Error("The bot did not send a message");
    expect(last.parse_mode).toBe("HTML");
    return last;
  }

  return {
    risk, watches, demo, qa, alertSink, digestSink, say, click, latest, sent, deleteMessage,
    setError: (error_code: number, description = "Fake Telegram response") => { telegramError = { error_code, description }; },
  };
}

function button(message: SentMessage, text: string, index = 0): string {
  const found = message.reply_markup?.inline_keyboard.flat().filter((item) => item.text === text)[index];
  if (!found || !("callback_data" in found)) throw new Error(`Missing callback button '${text}'`);
  expect(Buffer.byteLength(found.callback_data)).toBeLessThan(64);
  return found.callback_data;
}

function memorySettings(initial = DEFAULT_CHAT_SETTINGS) {
  const saved = new Map<number, ChatSettings>();
  const get = vi.fn(async (id: number) => ({ ...(saved.get(id) ?? initial) }));
  const update = vi.fn(async (id: number, patch: Partial<ChatSettings>) => {
    const prefs = { ...(await get(id)), ...patch };
    saved.set(id, prefs);
    return prefs;
  });
  return { get, update };
}

describe("ember Telegram bot", () => {
  it("publishes the command menu in order and uses the same commands and descriptions in help", async () => {
    const names = ["positions", "radar", "watch", "wallets", "funding", "rates", "whatif", "stress", "mute", "settings", "demo", "help"];
    expect(BOT_COMMANDS.map(({ command }) => command)).toEqual(names);
    expect(BOT_COMMANDS.find(({ command }) => command === "stress")?.description).toBe("Stress test and what it takes to be safe");
    const { say } = setup();
    const help = (await say("/help")).text;
    expect(help).toContain("Read-only: no wallet connect, no signing.");
    expect([...help.matchAll(/<code>\/(\w+)/gu)].map(([, name]) => name)).toEqual(names);
    expect([...help.matchAll(/<b>(Monitor|Markets|Settings)<\/b>/gu)].map(([, group]) => group))
      .toEqual(["Monitor", "Markets", "Settings"]);
    for (const { command, description } of BOT_COMMANDS) {
      expect(description.length).toBeGreaterThan(0);
      expect(description.length).toBeLessThanOrEqual(256);
      expect(help).toMatch(new RegExp(`/${command}[^\\n]* · ${description}`, "u"));
    }
  });

  it("onboards users and saves a watch only after a successful lookup", async () => {
    const { say, click, risk, watches } = setup();
    const lookup = vi.spyOn(risk, "getRisk");
    const welcome = await say("/start");
    expect(welcome.text.split("\n")).toEqual([
      "Ember watches a Phoenix perps wallet and warns you before liquidation.",
      "Read-only: no wallet connect, no signing.",
      "Paste a wallet address to start, or try the demo.",
    ]);
    expect(welcome.reply_markup?.inline_keyboard.flat().map(({ text }) => text)).toEqual([
      "Try the demo", "Liquidation radar", "Watch a wallet",
    ]);
    expect((await say("/home")).text).toBe(welcome.text);
    expect((await click(button(welcome, "Watch a wallet"))).text).toBe("Send the wallet address you trade on Phoenix with.");
    expect((await say(`/watch ${"O".repeat(44)}`)).text)
      .toBe("That doesn't look like a Solana address. Paste the wallet address you trade with.");
    expect(lookup).not.toHaveBeenCalled();
    expect((await say(`/watch ${"A".repeat(44)}`)).text).toContain("Wallet data unavailable");
    expect(await watches.listByChat(42)).toEqual([]);

    const card = await say(`/watch ${okRisk.authority} My <Main>`);
    expect(card.text).toContain("My &lt;Main&gt;");
    expect(await watches.listByChat(42)).toMatchObject([{ authority: okRisk.authority, label: "My <Main>", demo: false }]);
    expect(await click(button(card, "Refresh"), card)).toMatchObject({
      text: expect.stringContaining("<b>ANT</b> short <code>1.74</code>"), method: "editMessageText", messageId: card.messageId,
    });
    expect(await click(button(card, "Funding"), card)).toMatchObject({
      text: expect.stringContaining("Net 24h · <code>$0.04</code> received"), method: "editMessageText", messageId: card.messageId,
    });
  });

  it("confirms only a standalone pasted address, before sending ordinary messages to Q&A", async () => {
    const { say, click, risk, watches, qa } = setup();
    const welcome = await say("/start");
    await click(button(welcome, "Watch a wallet"), welcome);

    const lookup = vi.spyOn(risk, "getRisk");
    const prompt = await say(`  ${okRisk.authority}\n`);
    expect(prompt.text).toBe("Watch <code>Cnu7…WX8o</code>?");
    expect(prompt.reply_markup?.inline_keyboard[0]?.map(({ text }) => text)).toEqual(["Watch", "Cancel"]);
    expect(lookup).not.toHaveBeenCalled();
    expect(qa.answer).not.toHaveBeenCalled();
    const canceled = await click(button(prompt, "Cancel"), prompt);
    expect(canceled).toMatchObject({ method: "editMessageText", text: "Watch canceled." });
    expect(canceled.reply_markup).toBeUndefined();
    expect(await watches.listByChat(42)).toEqual([]);

    const again = await say(okRisk.authority);
    expect(await click(button(again, "Watch"), again)).toMatchObject({
      method: "editMessageText", messageId: again.messageId, text: expect.stringContaining("<b>ANT</b>"),
    });
    expect(lookup).toHaveBeenCalledExactlyOnceWith(okRisk.authority);
    expect(await watches.listByChat(42)).toMatchObject([{ authority: okRisk.authority, demo: false }]);
    for (const message of ["O".repeat(44), `What is the risk for ${okRisk.authority}?`]) {
      expect((await say(message)).reply_markup).toBeUndefined();
      expect(qa.answer).toHaveBeenLastCalledWith({ chatId: 42 }, message);
    }
  });

  it("resolves each chat's watches, including the short references copied from /list", async () => {
    const { say, click, watches, sent } = setup();
    await say(`/watch ${okRisk.authority}`);
    const card = await say(`/watch ${dangerRisk.authority} Second Wallet`);
    expect((await say("/status")).text).toContain("<b>DANGER</b>");
    const compact = sent.at(-2)!;
    expect(compact.text.split("\n").filter(Boolean)).toEqual([
      "<b>Ember</b> · Wallet status",
      "<code>Cnu7…WX8o</code> · 🟢 <b>OK</b>",
      "Second Wallet · <code>9Nos…GQHN</code> · 🟠 <b>DANGER</b>",
    ]);
    expect((await say("/list")).text).toContain("<code>Cnu7…WX8o</code>");
    expect((await say("/status Cnu7…WX8o")).text).toContain("<b>ANT</b> short <code>1.74</code>");
    expect((await click(button(card, "Funding"), card)).text).toContain("<code>$18.50</code> paid");
    expect((await say("/liqs Second Wallet")).text).toContain("No liquidation history");
    expect((await say("/help")).text).toContain("/whatif &lt;SYMBOL&gt; &lt;±pct&gt;");
    const more = await click(button(card, "More"), card);
    expect((await click(button(more, "Unwatch"), more, 43)).text).toContain("watch is no longer active");
    expect(await watches.listByChat(42)).toHaveLength(2);
    expect((await say("/unwatch SECOND WALLET")).text).toContain("Stopped watching Second Wallet");
    expect((await click(button(card, "Refresh"))).text).toContain("watch is no longer active");
  });

  it("binds the shock button to the card's wallet and riskiest symbol", async () => {
    const { say, click, risk } = setup();
    const simulate = vi.spyOn(risk, "whatIf");
    await say(`/watch ${okRisk.authority} First`);
    const card = await say(`/watch ${dangerRisk.authority} Second`);
    const menu = await click(button(card, "What-if"), card);
    const match = button(menu, "−10%");
    expect(await click(match, menu)).toMatchObject({
      text: expect.stringContaining("SOL would be liquidated."), method: "editMessageText", messageId: card.messageId,
    });
    expect(simulate).toHaveBeenLastCalledWith(dangerRisk.authority, [{ symbol: "SOL", pct: -0.10 }]);
    await say("/whatif ant −10");
    expect(simulate).toHaveBeenLastCalledWith(okRisk.authority, [{ symbol: "ANT", pct: -0.10 }]);
    expect((await say("/whatif BTC -110")).text).toContain("Enter a percent of −100 or higher");
    expect(simulate).toHaveBeenCalledTimes(2);
  });

  it("uses optional analysis for warning or worse and names the isolated account", async () => {
    const { say, risk } = setup();
    const analysis = await risk.analyze(dangerRisk.authority);
    const analyze = vi.spyOn(risk, "analyze");
    const safe = await say(`/positions ${okRisk.authority}`);
    expect(safe.text).not.toContain("USDC");
    expect(analyze).not.toHaveBeenCalled();

    vi.spyOn(risk, "getRisk").mockResolvedValue({ ...dangerRisk, level: "warning" });
    analyze.mockResolvedValueOnce({
      ...analysis, safety: { ...analysis.safety!, subaccountIndex: 0, addCollateralUsd: 139.75, reduceFraction: 0.346 },
    });
    const warning = await say(`/positions ${dangerRisk.authority}`);
    expect(warning.text).toContain("SOL is 8.2% from liquidation. Add ~$140 USDC or close 35% to get back to WATCH.");
    expect(warning.text).toContain("1.9× daily move");
    expect(warning.text).not.toMatch(/Read-only|σ/u);
    expect(analyze).toHaveBeenCalledExactlyOnceWith(dangerRisk.authority);

    analyze.mockResolvedValueOnce({
      ...analysis, safety: { ...analysis.safety!, subaccountIndex: 2, addCollateralUsd: 22.39, reduceFraction: null },
    });
    expect((await say(`/positions ${dangerRisk.authority}`)).text)
      .toContain("SOL is 8.2% from liquidation. Add ~$22 USDC to isolated account 2 or close the position.");

    analyze.mockRejectedValueOnce(new Error("Analysis unavailable"));
    const unavailable = await say(`/positions ${dangerRisk.authority}`);
    expect(unavailable.text).toContain("WARNING");
    expect(unavailable.text).not.toContain("USDC");
  });

  it("opens the More menu and its six-line glossary, with back navigation to the overview", async () => {
    const { say, click } = setup();
    const overview = await say(`/watch ${dangerRisk.authority} Desk`);
    expect(overview.reply_markup?.inline_keyboard.map((row) => row.map(({ text }) => text))).toEqual([
      ["· Overview ·", "Funding", "What-if", "Stress"], ["Refresh", "More"],
    ]);
    const more = await click(button(overview, "More"), overview);
    expect(more).toMatchObject({ method: "editMessageText", messageId: overview.messageId });
    expect(more.reply_markup?.inline_keyboard.map((row) => row.map(({ text }) => text))).toEqual([
      ["History", "What do these numbers mean?"], ["Unwatch", "Back"],
    ]);
    const glossary = await click(button(more, "What do these numbers mean?"), more);
    expect(glossary).toMatchObject({ method: "editMessageText", messageId: overview.messageId });
    expect(glossary.text.split("\n").slice(2).map((line) => line.match(/^<b>(.+):<\/b>/u)?.[1])).toEqual([
      "Liq", "Distance", "× daily move", "Buffer", "Levels", "No stop-loss",
    ]);
    const previous = await click(button(glossary, "Back"), glossary);
    expect(previous.text).toBe(more.text);
    expect((await click(button(previous, "Back"), previous)).text).toBe(overview.text);
  });

  it("opens stress for a selected wallet and edits a text overview in place", async () => {
    const { say, click, risk, watches } = setup();
    await watches.add({ chatId: 42, authority: okRisk.authority, label: "First", demo: false, createdAt: 1 });
    await watches.add({ chatId: 42, authority: dangerRisk.authority, label: "Desk", demo: false, createdAt: 2 });
    const analyze = vi.spyOn(risk, "analyze");
    expect((await say("/stress")).text).toContain("<b>Ember</b> · First · Stress test");
    const command = await say("/stress desk");
    expect(command).toMatchObject({ method: "sendMessage", text: expect.stringContaining("<b>Ember</b> · Desk · Stress test") });
    expect(analyze).toHaveBeenLastCalledWith(dangerRisk.authority);

    const overview = await say("/positions Desk");
    const tab = await click(button(overview, "Stress"), overview);
    expect(tab).toMatchObject({ method: "editMessageText", messageId: overview.messageId, text: command.text });
    expect(button(tab, "· Stress ·")).toBeTruthy();
    expect((await click(button(tab, "Back"), tab)).text).toBe(overview.text);
    expect(analyze.mock.calls).toEqual([
      [okRisk.authority], [dangerRisk.authority], [dangerRisk.authority], [dangerRisk.authority], [dangerRisk.authority],
    ]);
  });

  it("keeps the photo and shortens a long stress result to fit its caption", async () => {
    const riskCard = vi.fn<NonNullable<BotDeps["cards"]>["riskCard"]>().mockResolvedValue(new Uint8Array([137, 80, 78, 71]));
    const { say, click, risk } = setup(undefined, undefined, { riskCard });
    const analysis = await risk.analyze("demo:42");
    const first = analysis.stress[0]!;
    analysis.stress.push(
      { ...first, label: "Equities −5%", liquidated: ["AAPL", "MSFT", "GOOG"], bufferUsd: -24009.03 },
      { ...first, label: "Commodities −5%", liquidated: ["GOLD", "SILVER", "OIL"], bufferUsd: 123456.78 },
    );
    analysis.correlations = Array.from({ length: 3 }, (_, index) =>
      ({ a: `LARGE-MARKET-${index}`, b: `OTHER-MARKET-${index}`, rho: 0.85, effect: "concentrates" }),
    );
    analysis.exposure = (["crypto", "equities", "commodities", "fx", "other"] as const)
      .map((assetClass) => ({ assetClass, longUsd: 123456.12, shortUsd: 234567.34 }));
    expect(formatStress(analysis, "Demo").length).toBeGreaterThan(1024);
    const analyze = vi.spyOn(risk, "analyze").mockResolvedValue(analysis);

    const photo = await say("/demo");
    const tab = await click(button(photo, "Stress"), photo);
    expect(tab).toMatchObject({ method: "editMessageCaption", messageId: photo.messageId });
    expect(tab.text.length).toBeLessThanOrEqual(1024);
    expect(tab.text).toContain("2σ");
    expect(tab.text).toContain("Commodities −5%");
    expect(tab.text).toContain("Add ~$143 USDC, or close 35% of SOL (before fees).");
    expect(tab.text).not.toContain("Funding moves");
    expect(tab.text).not.toContain("Correlation");
    expect(tab.text).not.toContain("Exposure");
    expect(analyze.mock.calls).toEqual([["demo:42"], ["demo:42"]]);
    expect(await click(button(tab, "Back"), tab)).toMatchObject({
      method: "editMessageCaption", messageId: photo.messageId, text: expect.stringContaining("SOL liq distance"),
    });
    expect(riskCard).toHaveBeenCalledTimes(1);
  });

  it("starts the demo and forwards ordinary messages to Q&A", async () => {
    const { say, click, watches, demo, qa } = setup();
    const start = vi.spyOn(demo, "start");
    const welcome = await say("/start");
    const card = await click(button(welcome, "Try the demo"));
    expect(card.text).toContain("SOL");
    expect(card.text).toContain("Demo running · alerts over ~3 min");
    await say("/demo");
    expect(start).toHaveBeenCalledTimes(2);
    expect(await watches.listByChat(42)).toMatchObject([{ authority: "demo:42", label: "Demo", demo: true }]);
    expect((await say("Am I safe?")).text).toContain("Status &lt;unsafe&gt; &amp; ready");
    expect(qa.answer).toHaveBeenCalledWith({ chatId: 42 }, "Am I safe?");
  });

  it("shows wallet risk on the home dashboard and manages watched wallets from the list", async () => {
    const { say, click, watches } = setup();
    await watches.add({ chatId: 42, authority: okRisk.authority, label: "Main <1>", demo: false, createdAt: 1 });
    await watches.add({ chatId: 42, authority: dangerRisk.authority, label: "Hedge", demo: false, createdAt: 2 });
    const home = await say("/start");
    expect(home.text).toContain("🟢 Main &lt;1&gt; · <code>Cnu7…WX8o</code> · <code>80.0% · 20.0× a typical day's move</code>");
    expect(home.text).toContain("🟠 Hedge · <code>9Nos…GQHN</code> · <code>8.2% · 1.9× a typical day's move</code>");
    expect((await say("/home")).text).toBe(home.text);
    expect(home.reply_markup?.inline_keyboard.flat().map(({ text }) => text)).toEqual(["Positions", "Radar", "Settings"]);
    expect((await click(button(home, "Positions"), home)).text).toContain("<b>Ember</b> · Hedge");
    expect((await click(button(home, "Settings"), home)).text).toContain("Own AI key:");

    const list = await say("/wallets");
    expect(list.text).toContain("🟠 Hedge · <code>9Nos…GQHN</code>");
    expect((await say("/list")).text).toBe(list.text);
    expect(list.reply_markup?.inline_keyboard.map((row) => row.map(({ text }) => text))).toEqual([
      ["View", "Remove"], ["View", "Remove"],
    ]);
    const view = await click(button(list, "View", 1), list);
    expect(view).toMatchObject({ method: "editMessageText", messageId: list.messageId, text: expect.stringContaining("Hedge") });
    const after = await click(button(list, "Remove", 1), list);
    expect(after).toMatchObject({ method: "editMessageText", messageId: list.messageId, text: expect.stringContaining("Main &lt;1&gt;") });
    expect(after.text).not.toContain("Hedge");
    expect(await watches.listByChat(42)).toMatchObject([{ authority: okRisk.authority }]);
    expect((await say("/positions Main <1>")).text).toBe((await say("/status Main <1>")).text);
  });

  it("uses wallet funding without an argument and shows market funding when given a symbol", async () => {
    const market: MarketFunding = {
      symbol: "SOL", ratePctHourly: 0.0013, avg24hPctHourly: 0.0011, aprPct: 11.5, markPrice: 180, at: 1,
    };
    const funding = vi.fn(async (symbol: string) =>
      symbol === "SOL" ? market : symbol === "BTC" ? { ...market, symbol, ratePctHourly: -0.0013, aprPct: -11.5 } : null,
    );
    const { say, risk, watches } = setup(undefined, undefined, undefined, { markets: { funding, fundingBoard: async () => [] } });
    await watches.add({ chatId: 42, authority: okRisk.authority, demo: false, createdAt: 1 });
    const walletFunding = vi.spyOn(risk, "getFunding");
    expect((await say("/funding")).text).toContain("Net 24h · <code>$0.04</code> received");
    expect(walletFunding).toHaveBeenCalledExactlyOnceWith(okRisk.authority);
    expect(funding).not.toHaveBeenCalled();
    const sol = await say("/funding sol");
    expect(sol.text).toContain("SOL funding");
    expect(sol.text).toContain("<code>+0.0013%/h</code> · <code>+11.5% APR</code>");
    expect(sol.text).toContain("24h average <code>+0.0011%/h</code>");
    expect(sol.text).toContain("Longs pay shorts");
    expect(funding).toHaveBeenLastCalledWith("SOL");
    expect((await say("/funding BTC")).text).toContain("Shorts pay longs");
    expect((await say("/funding INVALID")).text).toContain("Unknown market. Use /rates.");
    expect((await setup().say("/funding SOL")).text).toContain("Market rates unavailable.");
  });

  it("sorts the two ends of the rates board by APR", async () => {
    const input = [5, 31, -63, -20, 15, 40, -52, 62, -36, 51, -41, -4];
    const markets = input.map((aprPct, index) => ({
      symbol: `M${index}`, aprPct, ratePctHourly: (index + 1) / 1_000, avg24hPctHourly: 0, markPrice: 100, at: 1,
    }));
    const { say } = setup(undefined, undefined, undefined, {
      markets: { funding: async () => null, fundingBoard: async () => markets },
    });
    const board = (await say("/rates")).text;
    expect(board).toContain("Hourly rates · Positive means longs pay shorts");
    expect(board.split("\n").filter((line) => line.startsWith("<code>")).map((line) => line.match(/<code>(M\d+)/u)?.[1]))
      .toEqual(["M7", "M9", "M5", "M1", "M4", "M2", "M6", "M10", "M8", "M3"]);
    expect(markets.map(({ aprPct }) => aprPct)).toEqual(input);
  });

  it("applies all mute durations and displays the mute footer on photo and text cards", async () => {
    const now = Date.parse("2026-12-07T13:00Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const settings = memorySettings();
    const riskCard = vi.fn<NonNullable<BotDeps["cards"]>["riskCard"]>().mockResolvedValue(new Uint8Array([137, 80, 78, 71]));
    try {
      const { say, click } = setup(undefined, undefined, { riskCard }, { settings });
      let mute = await say("/mute");
      expect(mute.text).toContain("Alerts: on");
      for (const hours of [8, 24, 1]) {
        const muted = await click(button(mute, `Mute ${hours}h`), mute);
        expect(muted).toMatchObject({ method: "editMessageText", messageId: mute.messageId });
        expect(settings.update).toHaveBeenLastCalledWith(42, { mutedUntil: now + hours * 3_600_000 });
        expect(muted.reply_markup?.inline_keyboard[0]?.map(({ text }) => text)).toEqual(["Unmute"]);
        if (hours !== 1) mute = await click(button(muted, "Unmute"), muted);
      }
      const photo = await say(`/positions ${dangerRisk.authority}`);
      expect(photo).toMatchObject({ method: "sendPhoto", text: expect.stringContaining("Alerts muted until 14:00 UTC") });
      const text = await setup(undefined, undefined, undefined, { settings }).say(`/positions ${dangerRisk.authority}`);
      expect(text.text).toContain("Alerts muted until 14:00 UTC");

      const panel = await say("/settings");
      expect(panel.text).toContain("Alerts: muted until 14:00 UTC (21:00 WIB)");
      const unmuted = await click(button(panel, "Unmute"), panel);
      expect(unmuted).toMatchObject({ method: "editMessageText", messageId: panel.messageId, text: expect.stringContaining("Alerts: on") });
      expect(settings.update).toHaveBeenLastCalledWith(42, { mutedUntil: 0 });
      expect((await say(`/positions ${dangerRisk.authority}`)).text).not.toContain("Alerts muted");
      expect((await setup().say("/mute")).text).toContain("Alerts: controls unavailable");
    } finally {
      clock.mockRestore();
    }
  });

  it("updates digest hours in place and sends a sample without changing preferences", async () => {
    const settings = memorySettings({ ...DEFAULT_CHAT_SETTINGS, lastDigestDate: "2026-12-06" });
    const preview = vi.fn(async (chatId: number): Promise<Digest> => ({
      chatId, at: Date.parse("2026-12-07T02:00Z"),
      wallets: [{ authority: dangerRisk.authority, label: "Desk <1>", risk: dangerRisk }],
      failed: [{ authority: okRisk.authority, label: "Offline" }],
    }));
    const { say, click, digestSink, latest } = setup(undefined, undefined, undefined, { settings, digest: { preview } });
    const panel = await say("/settings");
    expect(panel.text).toContain("Daily digest: 08:00 WIB (01:00 UTC)");
    expect(panel.text).toContain("Own AI key: not available on this server");
    expect(panel.reply_markup?.inline_keyboard.map((row) => row.map(({ text }) => text))).toEqual([
      ["Mute 1h", "Mute 8h", "Mute 24h"],
      ["Digest off", "07:00 WIB", "· 08:00 WIB ·", "12:00 WIB", "19:00 WIB"],
      ["Send sample digest"],
    ]);
    for (const [label, utc] of [
      ["Digest off", null], ["07:00 WIB", 0], ["· 08:00 WIB ·", 1], ["12:00 WIB", 5], ["19:00 WIB", 12],
    ] as const) {
      const updated = await click(button(panel, label), panel);
      expect(updated).toMatchObject({ method: "editMessageText", messageId: panel.messageId });
      const selected = label.replace(/^· | ·$/gu, "");
      expect(updated.text).toContain(utc === null ? "Daily digest: off" : `Daily digest: ${selected} (${String(utc).padStart(2, "0")}:00 UTC)`);
      expect(button(updated, `· ${selected} ·`)).toBeTruthy();
      expect(settings.update).toHaveBeenLastCalledWith(42, { digestHourUtc: utc });
    }
    const sample = await click(button(panel, "Send sample digest"), panel);
    expect(sample).toMatchObject({ method: "sendMessage", text: expect.stringContaining("Daily digest · 2026-12-07") });
    expect(preview).toHaveBeenCalledExactlyOnceWith(42);
    expect(sample.text).toContain("🟠 <b>DANGER</b> · Desk &lt;1&gt;");
    expect(sample.text).toContain("SOL long · liq <code>8.2% · 1.9× a typical day's move</code>");
    expect(sample.text).toContain("Equity <code>$192.60</code> · Funding 24h <code>$2.25</code> paid");
    expect(sample.text).toContain("Offline · <code>Cnu7…WX8o</code> · risk unavailable");
    expect(button(sample, "Positions")).toBeTruthy();
    expect(settings.update).toHaveBeenCalledTimes(5);
    expect(await settings.get(42)).toEqual({ mutedUntil: 0, digestHourUtc: 12, lastDigestDate: "2026-12-06" });
    await digestSink.sendDigest({ chatId: 42, at: Date.parse("2026-12-07T02:00Z"), wallets: [], failed: [] });
    expect(latest().text).toContain("No live wallets watched.");
    expect(button(latest(), "Positions")).toBeTruthy();
  });

  it("renders Liquidation Radar and watches the wallet shown on the original card after a refresh", async () => {
    const entries: RadarEntry[] = [
      {
        authority: criticalRisk.authority, level: "critical", riskTier: "liquidatable", equityUsd: 10,
        closest: { ...criticalRisk.positions[0]!, symbol: "BTC", side: "short", distancePct: 0.012, distanceSigma: 0.3 },
        positionsCount: 1, at: Date.now() - 12_000,
      },
      {
        authority: dangerRisk.authority, level: "danger", riskTier: "atRisk", equityUsd: dangerRisk.equityUsd,
        closest: dangerRisk.positions[0]!, positionsCount: 2, at: Date.now() - 5_000,
      },
    ];
    const top = vi.fn<(n: number) => Promise<RadarEntry[]>>()
      .mockResolvedValueOnce(entries).mockResolvedValue([...entries].reverse());
    const { say, click, watches, risk } = setup(undefined, { top });
    const lookup = vi.spyOn(risk, "getRisk");

    const radar = await say("/radar");
    expect(radar.text).toContain("<b>Ember</b> · Radar");
    expect(radar.text).toMatch(/Data \d+s old/u);
    expect(radar.text).not.toContain("Read-only");
    expect(radar.text).toContain("1. <code>BP7s…bxKz</code> · 🔴 <b>CRITICAL</b>\nBTC short · <code>1.2% · 0.3× a typical day's move</code> · Eq <code>$10.00</code>");
    const watch = button(radar, "Watch #2");
    const refreshed = await click(button(radar, "Refresh"), radar);
    expect(refreshed).toMatchObject({ method: "editMessageText", messageId: radar.messageId });
    expect(button(refreshed, "Watch #2")).not.toBe(watch);
    expect((await click(watch, radar)).text).toContain("Radar #2");
    expect(lookup).toHaveBeenCalledExactlyOnceWith(dangerRisk.authority);
    expect(await watches.listByChat(42)).toMatchObject([{ authority: dangerRisk.authority, label: "Radar #2", demo: false }]);
    expect(top.mock.calls).toEqual([[5], [5]]);

    const welcome = await say("/start");
    expect((await click(button(welcome, "Radar"))).text).toContain("<b>Ember</b> · Radar");
    expect((await say("/help")).text).toContain("<code>/radar</code>");
  });

  it("reports an empty or unavailable Liquidation Radar", async () => {
    const emptyRadar = setup(undefined, { top: vi.fn().mockResolvedValue([]) });
    const empty = await emptyRadar.say("/radar");
    expect(empty.text).toContain("No wallets with a known liquidation distance.");
    expect(empty.reply_markup?.inline_keyboard.flat().map(({ text }) => text)).toEqual(["Refresh"]);

    const withoutRadar = setup();
    expect((await withoutRadar.say("/radar")).text).toContain("Liquidation radar unavailable");
    expect(withoutRadar.qa.answer).not.toHaveBeenCalled();
  });

  it("navigates a live photo without sending new messages and re-renders on refresh", async () => {
    const riskCard = vi.fn<NonNullable<BotDeps["cards"]>["riskCard"]>().mockResolvedValue(new Uint8Array([137, 80, 78, 71]));
    const { say, click, risk, sent } = setup(undefined, { top: async () => [] }, { riskCard });
    const history = vi.spyOn(risk, "getPriceHistory");
    const photo = await say(`/status ${dangerRisk.authority}`);
    expect(photo).toMatchObject({ method: "sendPhoto", upload: expect.any(InputFile) });
    expect(photo.text.length).toBeLessThan(1024);
    expect(photo.text).toContain("SOL liq distance <code>8.2% · 1.9× a typical day's move</code>");
    expect(photo.text).toContain("Buffer <code>$147.60</code>");
    expect(photo.text).toContain("SOL is 8.2% from liquidation. Add ~$143 USDC or close 35% to get back to WATCH.");
    expect(photo.text).not.toMatch(/Read-only|σ/u);
    expect(photo.reply_markup?.inline_keyboard.map((row) => row.map(({ text }) => text))).toEqual([
      ["· Overview ·", "Funding", "What-if", "Stress"], ["Refresh", "More"],
    ]);
    expect(riskCard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      demo: false, risk: dangerRisk, history: { SOL: expect.arrayContaining([expect.objectContaining({ price: 180 })]) },
    }));
    expect(history).toHaveBeenCalledExactlyOnceWith(dangerRisk.authority, "SOL");

    const liqs = vi.spyOn(risk, "getLiquidations").mockResolvedValue([{
      timestamp: Date.parse("2026-12-06T09:00Z"), symbol: "SOL", kind: "market_order", role: "liquidatee", signature: "long-signature",
    }]);
    const more = await click(button(photo, "More"), photo);
    const historyTab = await click(button(more, "History"), more);
    expect(historyTab.text).toContain("<b>Liquidations</b>\n2026-12-06 UTC · <b>SOL</b>");
    expect(liqs).toHaveBeenCalledExactlyOnceWith(dangerRisk.authority);
    const moreAgain = await click(button(historyTab, "Back"), historyTab);
    expect(moreAgain.text).toBe(more.text);
    expect((await click(button(moreAgain, "Back"), moreAgain)).text).toBe(photo.text);
    const funding = await click(button(photo, "Funding"), photo);
    expect(funding.text).toContain("<b>Funding</b>");
    expect(button(funding, "· Funding ·")).toBeTruthy();
    const overview = await click(button(funding, "Overview"), funding);
    expect(overview.text).toBe(photo.text);

    const whatIf = await click(button(overview, "What-if"), overview);
    expect(whatIf.text).toContain("SOL long · Select a price move.");
    expect(whatIf.reply_markup?.inline_keyboard.map((row) => row.map(({ text }) => text))).toEqual([
      ["−5%", "−10%", "−20%", "+10%"], ["Back"],
    ]);
    const simulate = vi.spyOn(risk, "whatIf");
    for (const [label, pct] of [["−5%", -0.05], ["−10%", -0.10], ["−20%", -0.20], ["+10%", 0.10]] as const) {
      const result = await click(button(whatIf, label), whatIf);
      expect(result).toMatchObject({ method: "editMessageCaption", messageId: photo.messageId });
      expect(result.text).toContain(`SOL <code>${label}</code>`);
      expect(simulate).toHaveBeenLastCalledWith(dangerRisk.authority, [{ symbol: "SOL", pct }]);
    }
    const back = await click(button(whatIf, "Back"), whatIf);
    expect(back.text).toBe(photo.text);
    expect(riskCard).toHaveBeenCalledTimes(1);
    expect(sent.slice(1).every((message) => message.method === "editMessageCaption" && message.messageId === photo.messageId)).toBe(true);

    expect(await click(button(back, "Refresh"), back)).toMatchObject({
      method: "editMessageMedia", messageId: photo.messageId, upload: expect.any(InputFile),
    });
    expect(riskCard).toHaveBeenCalledTimes(2);
  });

  it("sends demo photos and uses the demo wallet reference for all tabs", async () => {
    const riskCard = vi.fn<NonNullable<BotDeps["cards"]>["riskCard"]>().mockResolvedValue(new Uint8Array([137, 80, 78, 71]));
    const { say, click, sent } = setup(undefined, undefined, { riskCard });
    const photo = await say("/demo");
    expect(photo).toMatchObject({ method: "sendPhoto", text: expect.stringContaining("Demo running") });
    expect(riskCard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      label: "Demo", demo: true, risk: expect.objectContaining({ authority: "demo:42" }), history: { SOL: expect.any(Array) },
    }));
    const menu = await click(button(photo, "What-if"), photo);
    await click(button(menu, "−20%"), menu);
    const back = await click(button(menu, "Back"), menu);
    await click(button(back, "Funding"), back);
    expect(sent.slice(1).every((message) => message.method === "editMessageCaption" && message.messageId === photo.messageId)).toBe(true);
  });

  it("keeps the multi-wallet status summary and opens a photo for the highest-risk wallet", async () => {
    const riskCard = vi.fn<NonNullable<BotDeps["cards"]>["riskCard"]>().mockResolvedValue(new Uint8Array([137, 80, 78, 71]));
    const { say, sent, watches } = setup(undefined, undefined, { riskCard });
    for (const account of [okRisk, dangerRisk]) {
      await watches.add({ authority: account.authority, chatId: 42, demo: false, createdAt: 1 });
    }
    expect(await say("/status")).toMatchObject({ method: "sendPhoto", text: expect.stringContaining("DANGER") });
    expect(sent[0]?.text).toContain("Wallet status");
    expect(sent[0]?.text).toContain("Cnu7…WX8o");
    expect(riskCard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ risk: dangerRisk }));
  });

  it("keeps the shock bound to an oversized symbol with a maximum-length live wallet reference", async () => {
    const { say, click, risk } = setup();
    const authority = "A".repeat(44);
    const symbol = "VERY-LONG-MARKET-SYMBOL";
    const position = { ...dangerRisk.positions[0]!, symbol };
    const account = { ...dangerRisk, authority, positions: [position] };
    vi.spyOn(risk, "getRisk").mockResolvedValueOnce(account).mockResolvedValueOnce(account)
      .mockResolvedValue({ ...account, positions: [okRisk.positions[0]!, position] });
    const whatIf = vi.spyOn(risk, "whatIf");
    const overview = await say(`/status ${authority}`);
    const menu = await click(button(overview, "What-if"), overview);
    await click(button(menu, "−10%"), menu);
    expect(whatIf).toHaveBeenCalledExactlyOnceWith(authority, [{ symbol, pct: -0.10 }]);
  });

  it("falls back to risk text, logs once, and can recover the photo in place", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const riskCard = vi.fn<NonNullable<BotDeps["cards"]>["riskCard"]>()
      .mockRejectedValueOnce(new Error("renderer unavailable"))
      .mockResolvedValueOnce(new Uint8Array([137, 80, 78, 71]))
      .mockRejectedValue(new Error("renderer unavailable again"));
    try {
      const { say, click, risk } = setup(undefined, undefined, { riskCard });
      const history = vi.spyOn(risk, "getPriceHistory");
      const text = await say(`/status ${dangerRisk.authority}`);
      expect(text).toMatchObject({ method: "sendMessage", text: expect.stringContaining("<b>SOL</b> long") });
      expect(history.mock.calls).toEqual([[dangerRisk.authority, "SOL"], [dangerRisk.authority, "ANT"]]);
      const photo = await click(button(text, "Refresh"), text);
      expect(photo).toMatchObject({ method: "editMessageMedia", messageId: text.messageId });
      const refreshed = await click(button(photo, "Refresh"), photo);
      expect(refreshed).toMatchObject({ method: "editMessageCaption", text: expect.stringContaining("Chart from prior refresh") });
      expect(refreshed.text.length).toBeLessThan(1024);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Using text cards"));
    } finally {
      warn.mockRestore();
    }
  });

  it("answers unchanged edits and unknown callbacks without sending anything", async () => {
    const { say, click, sent, setError } = setup();
    const card = await say(`/status ${okRisk.authority}`);
    setError(400, "Bad Request: message is not modified");
    await click(button(card, "· Overview ·"), card);
    await click("stale:action", card);
    expect(sent).toEqual([card]);
  });

  it("sends photos only for danger and critical escalations and for liquidation", async () => {
    const riskCard = vi.fn<NonNullable<BotDeps["cards"]>["riskCard"]>().mockResolvedValue(new Uint8Array([137, 80, 78, 71]));
    const { alertSink, sent } = setup(undefined, undefined, { riskCard });
    const base: AlertEvent = {
      authority: dangerRisk.authority, at: dangerRisk.at, previousLevel: "watch", kind: "level_up",
      level: "danger", risk: dangerRisk, position: dangerRisk.positions[0],
    };
    const events: AlertEvent[] = [
      base, { ...base, level: "critical" }, { ...base, kind: "liquidated", level: "critical" },
      { ...base, level: "warning" }, { ...base, kind: "level_down" },
    ];
    for (const event of events) await alertSink.send(42, event);
    expect(sent.map(({ method }) => method)).toEqual(["sendPhoto", "sendPhoto", "sendPhoto", "sendMessage", "sendMessage"]);
    expect(sent[2]?.text).toContain("Liquidation detected");
    expect(riskCard.mock.calls.map(([input]) => input.alert)).toEqual(events.slice(0, 3));
  });

  it("sends alerts with a wallet-specific status button and swallows only Telegram 403", async () => {
    const { say, click, alertSink, latest, setError } = setup();
    await say(`/watch ${criticalRisk.authority} Exit Risk`);
    const event: AlertEvent = {
      authority: criticalRisk.authority, at: criticalRisk.at, level: "critical", previousLevel: "danger",
      kind: "level_up", risk: criticalRisk, position: criticalRisk.positions[0],
    };
    await alertSink.send(42, event);
    const alert = latest();
    expect(alert.text).toContain("Exit Risk");
    expect((await click(button(alert, "Refresh"))).text).toContain("<b>CRITICAL</b>");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      setError(403);
      await expect(alertSink.send(42, event)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("403"));
      setError(500);
      await expect(alertSink.send(42, event)).rejects.toMatchObject({ error_code: 500 });
    } finally {
      warn.mockRestore();
    }
  });
});

describe("BYOK Telegram commands", () => {
  const apiKey = "secret-test-1234";

  it("deletes the key message before validation, saves it encrypted per chat, and removes it on request", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ember-commands-"));
    try {
      const store = new JsonKvStore<LlmConfig>(join(dir, "llm.json"));
      const secretKey = Buffer.alloc(32, 5);
      const fetch = vi.fn<typeof globalThis.fetch>();
      const { say, deleteMessage, qa } = setup({ store, secretKey, fetch });
      fetch.mockImplementation(async () => {
        expect(deleteMessage).toHaveBeenCalledOnce();
        expect(await store.get("42")).toBeUndefined();
        return Response.json({ choices: [{ message: { content: "OK" } }] });
      });

      await expect(say(`/setllm custom https://example.com/v1/ my-model ${apiKey}`))
        .resolves.toMatchObject({ text: expect.stringContaining("is configured") });
      expect(fetch).toHaveBeenCalledExactlyOnceWith("https://example.com/v1/chat/completions", expect.objectContaining({
        headers: expect.objectContaining({ authorization: `Bearer ${apiKey}` }),
      }));
      expect(JSON.parse(fetch.mock.calls[0]![1]?.body as string)).toMatchObject({ model: "my-model", max_tokens: 16 });
      const json = await readFile(store.filePath, "utf8");
      expect(json).not.toContain(apiKey);
      const saved = JSON.parse(json).entries["42"];
      expect(saved).toMatchObject({ preset: "custom", baseUrl: "https://example.com/v1", model: "my-model" });
      expect(decryptSecret(saved.keyBox, secretKey)).toBe(apiKey);
      fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
      expect((await say("/setllm openai other-model wrong-test-key")).text).toContain("rejected");
      expect(await readFile(store.filePath, "utf8")).toBe(json);
      expect((await say("/settings")).text).toContain("Own AI key: custom · my-model");
      expect((await say("/llm")).text).toContain("Provider · custom\nModel · <code>my-model</code>\nAPI key · <code>••••1234</code>");
      expect((await say("/llm", 43)).text).toContain("No LLM is configured");
      expect((await say("/unsetllm")).text).toContain("removed");
      expect(await store.get("42")).toBeUndefined();
      expect(qa.answer).not.toHaveBeenCalled();
      const prefs = await say("/settings");
      expect(prefs.text).toContain("Own AI key: not set");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a group command and asks the user to delete their key when Telegram cannot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ember-commands-"));
    try {
      const store = new JsonKvStore<LlmConfig>(join(dir, "llm.json"));
      const fetch = vi.fn<typeof globalThis.fetch>();
      const { say, deleteMessage, sent, qa } = setup({ store, secretKey: Buffer.alloc(32), fetch });
      deleteMessage.mockReturnValue(false);
      expect((await say(`/setllm openai my-model ${apiKey}`, 42, true)).text).toContain("private chat");
      expect(deleteMessage).toHaveBeenCalledOnce();
      expect(sent[0]?.text).toContain("Delete the message containing your API key");
      expect(sent.every(({ text }) => !text.includes(apiKey))).toBe(true);
      expect(fetch).not.toHaveBeenCalled();
      expect(await store.keys()).toEqual([]);
      expect(qa.answer).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("deletes a key command and keeps it out of Q&A when LLM setup is disabled", async () => {
    const { say, deleteMessage, qa } = setup();
    expect((await say(`/setllm openai my-model ${apiKey}`)).text).toContain("unavailable");
    expect(deleteMessage).toHaveBeenCalledOnce();
    expect(qa.answer).not.toHaveBeenCalled();
  });
});
