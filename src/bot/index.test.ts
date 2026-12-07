import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InlineKeyboardMarkup, User } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import type { AlertEvent } from "../core/types.js";
import type { LlmConfig, LlmSettingsDeps } from "../qa/llm/index.js";
import type { RadarEntry } from "../radar/radar.js";
import { JsonKvStore } from "../store/json-kv-store.js";
import { decryptSecret } from "../store/secret-box.js";
import { createBot, type BotDeps } from "./index.js";
import { criticalRisk, dangerRisk, FakeDemoControl, FakeRiskService, MemoryWatchStore, okRisk } from "./fakes.js";

type SentMessage = { text: string; parse_mode?: string; reply_markup?: InlineKeyboardMarkup };

function setup(llm?: LlmSettingsDeps, radar?: BotDeps["radar"]) {
  const risk = new FakeRiskService();
  const watches = new MemoryWatchStore();
  const demo = new FakeDemoControl();
  const qa = { answer: vi.fn().mockResolvedValue("Status <unsafe> & ready") };
  const { bot, alertSink } = createBot({ token: "123:test-token", risk, watches, demo, qa, llm, radar });
  bot.botInfo = {
    id: 123, is_bot: true, first_name: "ember", username: "ember_test_bot",
    can_join_groups: false, can_read_all_group_messages: false, supports_guest_queries: false,
    supports_inline_queries: false, needs_inline_query_location: false, can_connect_to_business: false,
    has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    has_topic_sidebar: false, can_manage_bots: false, supports_join_request_queries: false,
  };

  let updateId = 0;
  let errorCode: number | undefined;
  const sent: SentMessage[] = [];
  const deleteMessage = vi.fn<() => boolean>().mockReturnValue(true);
  bot.api.config.use(async (_previous, method, payload) => {
    if (method === "answerCallbackQuery") return { ok: true, result: true as never };
    if (method === "deleteMessage") return { ok: true, result: deleteMessage() as never };
    if (method !== "sendMessage") throw new Error(`Unexpected API call ${method}`);
    if (errorCode) return { ok: false, error_code: errorCode, description: "Fake Telegram response" };
    sent.push(payload as SentMessage);
    return { ok: true, result: undefined as never };
  });

  function message(userId: number, from?: User) {
    return {
      message_id: updateId,
      date: 0,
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
    return latest(!/^\/(setllm|llm|unsetllm)\b/u.test(text));
  }

  async function click(data: string, userId = 42) {
    await bot.handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId), data, chat_instance: String(userId),
        from: { id: userId, is_bot: false, first_name: "Trader" },
        message: { ...message(userId, bot.botInfo), text: "Risk card" },
      },
    });
    return latest();
  }

  function latest(expectHtml = true) {
    const last = sent.at(-1);
    if (!last) throw new Error("The bot did not send a message");
    if (expectHtml) expect(last.parse_mode).toBe("HTML");
    return last;
  }

  return { risk, watches, demo, qa, alertSink, say, click, latest, sent, deleteMessage, setError: (code: number) => { errorCode = code; } };
}

function button(message: SentMessage, text: string): string {
  const found = message.reply_markup?.inline_keyboard.flat().find((item) => item.text === text);
  if (!found || !("callback_data" in found)) throw new Error(`Missing callback button '${text}'`);
  expect(Buffer.byteLength(found.callback_data)).toBeLessThanOrEqual(64);
  return found.callback_data;
}

describe("ember Telegram bot", () => {
  it("onboards users and saves a watch only after a successful lookup", async () => {
    const { say, click, risk, watches } = setup();
    const lookup = vi.spyOn(risk, "getRisk");
    const welcome = await say("/start");
    expect(welcome.text).toContain("Read-only. No wallet connect and no signing.");
    expect(button(welcome, "Try the demo")).toBeTruthy();
    expect((await click(button(welcome, "Watch a wallet"))).text).toContain("/watch &lt;address&gt;");
    expect((await say(`/watch ${"O".repeat(44)}`)).text).toContain("valid base58 Solana address");
    expect(lookup).not.toHaveBeenCalled();
    expect((await say(`/watch ${"A".repeat(44)}`)).text).toContain("couldn't load this wallet");
    expect(await watches.listByChat(42)).toEqual([]);

    const card = await say(`/watch ${okRisk.authority} My <Main>`);
    expect(card.text).toContain("My &lt;Main&gt;");
    expect(await watches.listByChat(42)).toMatchObject([{ authority: okRisk.authority, label: "My <Main>", demo: false }]);
    expect((await click(button(card, "Refresh"))).text).toContain("Short 1.74 ANT");
    expect((await click(button(card, "Funding"))).text).toContain("Net 24h · $0.04 received");
  });

  it("resolves each chat's watches, including the short references copied from /list", async () => {
    const { say, click, watches } = setup();
    await say(`/watch ${okRisk.authority}`);
    const card = await say(`/watch ${dangerRisk.authority} Second Wallet`);
    const compact = await say("/status");
    expect(compact.text.split("\n")).toEqual([
      "<b>Wallet status</b>",
      "🟢 <code>Cnu7…WX8o</code> · OK",
      "🟠 Second Wallet · <code>9Nos…GQHN</code> · Danger",
    ]);
    expect((await say("/list")).text).toContain("• <code>Cnu7…WX8o</code>");
    expect((await say("/status Cnu7…WX8o")).text).toContain("Short 1.74 ANT");
    expect((await say("/funding second wallet")).text).toContain("$18.50 paid");
    expect((await say("/liqs Second Wallet")).text).toContain("no liquidation history");
    expect((await say("/help")).text).toContain("/whatif SOL -10");
    expect((await click(button(card, "Unwatch"), 43)).text).toContain("watch is no longer active");
    expect(await watches.listByChat(42)).toHaveLength(2);
    expect((await say("/unwatch SECOND WALLET")).text).toContain("Stopped watching Second Wallet");
    expect((await click(button(card, "Refresh"))).text).toContain("watch is no longer active");
  });

  it("binds the shock button to the card's wallet and riskiest symbol", async () => {
    const { say, click, risk } = setup();
    const simulate = vi.spyOn(risk, "whatIf");
    await say(`/watch ${okRisk.authority} First`);
    const card = await say(`/watch ${dangerRisk.authority} Second`);
    const match = button(card, "What if −10%");
    expect((await click(match)).text).toContain("Would cross liquidation thresholds for <b>SOL</b>");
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
    const card = await click(button(welcome, "Try the demo"));
    expect(card.text).toContain("SOL");
    expect(card.text).toContain("Alerts will arrive over the next ~3 minutes.");
    await say("/demo");
    expect(start).toHaveBeenCalledTimes(2);
    expect(await watches.listByChat(42)).toMatchObject([{ authority: "demo:42", label: "Demo", demo: true }]);
    expect((await say("Am I safe?")).text).toBe("Status &lt;unsafe&gt; &amp; ready");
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
    expect(radar.text).toContain("Closest to liquidation on Phoenix right now");
    expect(radar.text).toMatch(/Data \d+s old/u);
    expect(radar.text).toContain("🔴 <code>BP7s…bxKz</code> · BTC short · 1.2% to liq (0.3σ) · $10 equity");
    expect(radar.text).toContain("Public on-chain data · Read-only.");
    const watch = button(radar, "👁 Watch #2");
    expect(button(await click(button(radar, "🔄 Refresh")), "👁 Watch #2")).not.toBe(watch);
    expect((await click(watch)).text).toContain("Radar #2");
    expect(lookup).toHaveBeenCalledExactlyOnceWith(dangerRisk.authority);
    expect(await watches.listByChat(42)).toMatchObject([{ authority: dangerRisk.authority, label: "Radar #2", demo: false }]);
    expect(top.mock.calls).toEqual([[5], [5]]);

    const welcome = await say("/start");
    expect((await click(button(welcome, "🔥 Liquidation radar"))).text).toContain("Closest to liquidation");
    expect((await say("/help")).text).toContain("<code>/radar</code>");
  });

  it("reports an empty or unavailable Liquidation Radar", async () => {
    const emptyRadar = setup(undefined, { top: vi.fn().mockResolvedValue([]) });
    const empty = await emptyRadar.say("/radar");
    expect(empty.text).toContain("No wallets with a known liquidation distance right now.");
    expect(empty.reply_markup?.inline_keyboard.flat().map(({ text }) => text)).toEqual(["🔄 Refresh"]);

    const withoutRadar = setup();
    expect((await withoutRadar.say("/radar")).text).toContain("Liquidation radar is unavailable");
    expect(withoutRadar.qa.answer).not.toHaveBeenCalled();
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
    expect((await click(button(alert, "Refresh status"))).text).toContain("<b>Critical</b>");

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
      expect((await say("/llm")).text).toBe("Provider: custom\nModel: my-model\nAPI key: ••••1234");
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
