import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InputFile } from "grammy";
import type { InlineKeyboardMarkup, User } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import type { AlertEvent } from "../core/types.js";
import type { LlmConfig, LlmSettingsDeps } from "../qa/llm/index.js";
import type { RadarEntry } from "../radar/radar.js";
import { JsonKvStore } from "../store/json-kv-store.js";
import { decryptSecret } from "../store/secret-box.js";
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

function setup(llm?: LlmSettingsDeps, radar?: BotDeps["radar"], cards?: BotDeps["cards"]) {
  const risk = new FakeRiskService();
  const watches = new MemoryWatchStore();
  const demo = new FakeDemoControl();
  const qa = { answer: vi.fn().mockResolvedValue("Status <unsafe> & ready") };
  const { bot, alertSink } = createBot({ token: "123:test-token", risk, watches, demo, qa, llm, radar, cards });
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
    risk, watches, demo, qa, alertSink, say, click, latest, sent, deleteMessage,
    setError: (error_code: number, description = "Fake Telegram response") => { telegramError = { error_code, description }; },
  };
}

function button(message: SentMessage, text: string): string {
  const found = message.reply_markup?.inline_keyboard.flat().find((item) => item.text === text);
  if (!found || !("callback_data" in found)) throw new Error(`Missing callback button '${text}'`);
  expect(Buffer.byteLength(found.callback_data)).toBeLessThan(64);
  return found.callback_data;
}

describe("ember Telegram bot", () => {
  it("onboards users and saves a watch only after a successful lookup", async () => {
    const { say, click, risk, watches } = setup();
    const lookup = vi.spyOn(risk, "getRisk");
    const welcome = await say("/start");
    expect(welcome.text).toContain("Phoenix · Read-only");
    expect(button(welcome, "Demo")).toBeTruthy();
    expect((await click(button(welcome, "Watch a wallet"))).text).toContain("/watch &lt;address&gt;");
    expect((await say(`/watch ${"O".repeat(44)}`)).text).toContain("valid base58 Solana address");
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

  it("resolves each chat's watches, including the short references copied from /list", async () => {
    const { say, click, watches } = setup();
    await say(`/watch ${okRisk.authority}`);
    const card = await say(`/watch ${dangerRisk.authority} Second Wallet`);
    const compact = await say("/status");
    expect(compact.text.split("\n").filter(Boolean)).toEqual([
      "<b>Ember</b> · Wallet status",
      "<code>Cnu7…WX8o</code> · 🟢 <b>OK</b>",
      "Second Wallet · <code>9Nos…GQHN</code> · 🟠 <b>DANGER</b>",
      "<i>Phoenix · Read-only</i>",
    ]);
    expect((await say("/list")).text).toContain("<code>Cnu7…WX8o</code>");
    expect((await say("/status Cnu7…WX8o")).text).toContain("<b>ANT</b> short <code>1.74</code>");
    expect((await say("/funding second wallet")).text).toContain("<code>$18.50</code> paid");
    expect((await say("/liqs Second Wallet")).text).toContain("No liquidation history");
    expect((await say("/help")).text).toContain("/whatif SOL -10");
    expect((await click(button(card, "Unwatch"), card, 43)).text).toContain("watch is no longer active");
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
      text: expect.stringContaining("Crosses liquidation threshold · SOL"), method: "editMessageText", messageId: card.messageId,
    });
    expect(simulate).toHaveBeenLastCalledWith(dangerRisk.authority, [{ symbol: "SOL", pct: -0.10 }]);
    await say("/whatif ant −10");
    expect(simulate).toHaveBeenLastCalledWith(okRisk.authority, [{ symbol: "ANT", pct: -0.10 }]);
    expect((await say("/whatif BTC -110")).text).toContain("Enter a percent of −100 or higher");
    expect(simulate).toHaveBeenCalledTimes(2);
  });

  it("starts the demo and forwards ordinary messages to Q&A", async () => {
    const { say, click, watches, demo, qa } = setup();
    const start = vi.spyOn(demo, "start");
    const welcome = await say("/start");
    const card = await click(button(welcome, "Demo"));
    expect(card.text).toContain("SOL");
    expect(card.text).toContain("Demo running · alerts over ~3 min");
    await say("/demo");
    expect(start).toHaveBeenCalledTimes(2);
    expect(await watches.listByChat(42)).toMatchObject([{ authority: "demo:42", label: "Demo", demo: true }]);
    expect((await say("Am I safe?")).text).toContain("Status &lt;unsafe&gt; &amp; ready");
    expect(qa.answer).toHaveBeenCalledWith({ chatId: 42 }, "Am I safe?");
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
    expect(radar.text).toMatch(/Phoenix · Read-only · \d+s old/u);
    expect(radar.text).toContain("1. <code>BP7s…bxKz</code> · 🔴 <b>CRITICAL</b>\nBTC short · <code>1.2% · 0.3σ</code> · Eq <code>$10.00</code>");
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
    expect(photo.text).toContain("SOL liq distance <code>8.2% · 1.9σ</code>");
    expect(photo.text).toContain("Buffer <code>$147.60</code>");
    expect(photo.reply_markup?.inline_keyboard.map((row) => row.map(({ text }) => text))).toEqual([
      ["· Overview ·", "Funding", "What-if"], ["Refresh", "Radar"],
    ]);
    expect(riskCard).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      demo: false, risk: dangerRisk, history: { SOL: expect.arrayContaining([expect.objectContaining({ price: 180 })]) },
    }));
    expect(history).toHaveBeenCalledExactlyOnceWith(dangerRisk.authority, "SOL");

    const funding = await click(button(photo, "Funding"), photo);
    expect(funding.text).toContain("<b>Funding</b>");
    expect(button(funding, "· Funding ·")).toBeTruthy();
    const overview = await click(button(funding, "Overview"), funding);
    expect(overview.text).toBe(photo.text);

    const whatIf = await click(button(overview, "What-if"), overview);
    expect(whatIf.text).toContain("SOL long · Select a price move.");
    expect(button(whatIf, "· What-if ·")).toBeTruthy();
    const simulate = vi.spyOn(risk, "whatIf");
    for (const [label, pct] of [["−5%", -0.05], ["−10%", -0.10], ["−20%", -0.20], ["+10%", 0.10]] as const) {
      const result = await click(button(whatIf, label), whatIf);
      expect(result).toMatchObject({ method: "editMessageCaption", messageId: photo.messageId });
      expect(result.text).toContain(`SOL <code>${label}</code>`);
      expect(simulate).toHaveBeenLastCalledWith(dangerRisk.authority, [{ symbol: "SOL", pct }]);
    }
    const back = await click(button(whatIf, "Back"), whatIf);
    expect(back.text).toBe(photo.text);
    const radar = await click(button(back, "Radar"), back);
    expect(radar.text).toContain("<b>Ember</b> · Radar");
    expect(button(radar, "· Radar ·")).toBeTruthy();
    expect(riskCard).toHaveBeenCalledTimes(1);
    expect(sent.slice(1).every((message) => message.method === "editMessageCaption" && message.messageId === photo.messageId)).toBe(true);

    expect(await click(button(radar, "Refresh"), radar)).toMatchObject({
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
    await click(button(menu, "Funding"), menu);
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
      expect((await say("/llm")).text).toContain("Provider · custom\nModel · <code>my-model</code>\nAPI key · <code>••••1234</code>");
      expect((await say("/llm", 43)).text).toContain("No LLM is configured");
      expect((await say("/unsetllm")).text).toContain("removed");
      expect(await store.get("42")).toBeUndefined();
      expect(qa.answer).not.toHaveBeenCalled();
      const help = (await say("/help")).text;
      for (const command of ["/setllm", "/llm", "/unsetllm"]) expect(help).toContain(command);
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
