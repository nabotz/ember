import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FakeRiskService, MemoryWatchStore, okRisk } from "../../bot/fakes.js";
import { JsonKvStore } from "../../store/json-kv-store.js";
import { encryptSecret } from "../../store/secret-box.js";
import { createKeywordQa } from "../index.js";
import { tools } from "../tools.js";
import { presetUrls } from "./config.js";
import { createLlmAnswerer, type LlmConfig } from "./index.js";

const chatId = 42;
const secretKey = Buffer.alloc(32, 9);
const apiKey = "provider-test-key";
let dir: string;

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "liqpilot-answerer-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function setup(preset: "openai" | "anthropic") {
  const store = new JsonKvStore<LlmConfig>(join(dir, "llm.json"));
  const risk = new FakeRiskService();
  const watches = new MemoryWatchStore();
  const fetch = vi.fn<typeof globalThis.fetch>();
  await watches.add({ chatId, authority: okRisk.authority, createdAt: 0, demo: false });
  await store.set(String(chatId), {
    preset, baseUrl: presetUrls[preset], model: "test-model", keyBox: encryptSecret(apiKey, secretKey),
  });
  const answerer = createLlmAnswerer({ store, secretKey, risk, watches, fetch });
  return { answerer, store, risk, watches, fetch };
}

const openAiCall = {
  id: "call_1", type: "function", function: { name: "get_account_risk", arguments: "{}" },
};
const anthropicCall = { type: "tool_use", id: "toolu_1", name: "get_account_risk", input: {} };
const openAiMessage = (message: object) => Response.json({ choices: [{ message }] });
const anthropicMessage = (...content: object[]) => Response.json({ content });

it("round-trips OpenAI tool calls and exposes the shared registry as JSON Schema", async () => {
  const { answerer, fetch } = await setup("openai");
  fetch.mockResolvedValueOnce(openAiMessage({ content: null, tool_calls: [openAiCall] }))
    .mockResolvedValueOnce(openAiMessage({ content: "Your wallet is OK." }));

  await expect(answerer({ chatId }, "Am I safe?")).resolves.toBe("Your wallet is OK.");
  const [url, first] = fetch.mock.calls[0]!;
  const body = JSON.parse(first?.body as string);
  expect(url).toBe("https://api.openai.com/v1/chat/completions");
  expect(first).toMatchObject({ headers: { authorization: `Bearer ${apiKey}` }, redirect: "error" });
  expect(first?.signal).toBeInstanceOf(AbortSignal);
  expect(body).toMatchObject({ model: "test-model", max_completion_tokens: 600 });
  expect(body.tools.map((tool: { function: { name: string } }) => tool.function.name)).toEqual(Object.keys(tools));
  expect(body.tools.find((tool: { function: { name: string } }) => tool.function.name === "simulate_price_shock"))
    .toMatchObject({ function: { parameters: { type: "object", required: ["symbol", "pct"] } } });
  expect(JSON.parse(fetch.mock.calls[1]![1]?.body as string).messages.slice(-2)).toEqual([
    { role: "assistant", content: null, tool_calls: [openAiCall] },
    { role: "tool", tool_call_id: openAiCall.id, content: JSON.stringify(okRisk) },
  ]);
});

it("round-trips Anthropic tool blocks using the native headers and message roles", async () => {
  const { answerer, fetch } = await setup("anthropic");
  const preamble = { type: "text", text: "Checking the wallet." };
  fetch.mockResolvedValueOnce(anthropicMessage(preamble, anthropicCall))
    .mockResolvedValueOnce(anthropicMessage({ type: "text", text: "Your wallet is OK." }));

  await expect(answerer({ chatId }, "Am I safe?")).resolves.toBe("Your wallet is OK.");
  const [url, first] = fetch.mock.calls[0]!;
  const body = JSON.parse(first?.body as string);
  expect(url).toBe("https://api.anthropic.com/v1/messages");
  expect(first?.headers).toMatchObject({ "x-api-key": apiKey, "anthropic-version": "2023-06-01" });
  expect(body).toMatchObject({ max_tokens: 600, tools: [{ name: "get_account_risk", input_schema: { type: "object" } },
    ...Object.keys(tools).slice(1).map((name) => expect.objectContaining({ name }))] });
  expect(JSON.parse(fetch.mock.calls[1]![1]?.body as string).messages.slice(-2)).toEqual([
    { role: "assistant", content: [preamble, anthropicCall] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: anthropicCall.id, content: JSON.stringify(okRisk) }] },
  ]);
});

it.each([{ preset: "openai", status: 401 }, { preset: "anthropic", status: 403 }] as const)(
  "maps $preset HTTP $status to a key rejection message",
  async ({ preset, status }) => {
    const { answerer, fetch } = await setup(preset);
    fetch.mockResolvedValue(new Response(null, { status }));
    await expect(answerer({ chatId }, "Am I safe?")).resolves.toMatch(/rejected.*\/llm/u);
  },
);

it("uses keyword Q&A when settings are absent or the provider fails", async () => {
  const { store, answerer, fetch, risk, watches } = await setup("openai");
  fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
  const fallback = createKeywordQa({ risk, watches });
  const qa = createKeywordQa({ risk, watches, answerer });
  const question = "What is my liquidation risk?";
  const reply = await fallback.answer({ chatId }, question);
  expect(await qa.answer({ chatId }, question)).toBe(reply);
  await store.delete(String(chatId));
  await expect(answerer({ chatId }, question)).resolves.toBeNull();
  expect(await qa.answer({ chatId }, question)).toBe(reply);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["openai", "anthropic"] as const)("runs at most four tool rounds with %s", async (preset) => {
  const { answerer, fetch, risk } = await setup(preset);
  const getRisk = vi.spyOn(risk, "getRisk");
  fetch.mockImplementation(async () => preset === "openai"
    ? openAiMessage({ tool_calls: [openAiCall] }) : anthropicMessage(anthropicCall));

  await expect(answerer({ chatId }, "Am I safe?")).resolves.toBeNull();
  expect(getRisk).toHaveBeenCalledTimes(4);
  expect(fetch).toHaveBeenCalledTimes(5);
  const final = JSON.parse(fetch.mock.calls[4]![1]?.body as string);
  expect(final.tool_choice).toEqual(preset === "openai" ? "none" : { type: "none" });
});
