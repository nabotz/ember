import { ZodError } from "zod";
import { decryptSecret } from "../../store/secret-box.js";
import type { JsonKvStore } from "../../store/json-kv-store.js";
import type { Answerer } from "../index.js";
import { findTool, type ToolContext } from "../tools.js";
import { WalletSelectionError } from "../wallets.js";
import type { LlmConfig } from "./config.js";
import { ProviderError, type Fetch } from "./http.js";
import { startAnswer, type ToolCall, type ToolResult } from "./providers.js";

export type { LlmConfig } from "./config.js";

export interface LlmSettingsDeps {
  store: JsonKvStore<LlmConfig>;
  secretKey: Buffer;
  fetch?: Fetch;
}

type LlmAnswererDeps = LlmSettingsDeps & Omit<ToolContext, "chatId">;
const MAX_TOOL_ROUNDS = 4;

async function runTool(ctx: ToolContext, { id, name, input }: ToolCall): Promise<ToolResult> {
  const tool = findTool(name);
  if (!tool) return { id, content: "Unknown tool. Use one of the provided tools.", isError: true };
  try {
    return { id, content: JSON.stringify(await tool.run(ctx, input)) };
  } catch (error) {
    const content = error instanceof WalletSelectionError ? error.message
      : error instanceof ZodError ? "Invalid tool arguments. Check the declared input schema."
      : "The Phoenix lookup failed.";
    return { id, content, isError: true };
  }
}

export function createLlmAnswerer({ store, secretKey, risk, watches, fetch }: LlmAnswererDeps): Answerer {
  return async ({ chatId }, text) => {
    try {
      const config = await store.get(String(chatId));
      if (!config) return null;
      const session = startAnswer({ ...config, apiKey: decryptSecret(config.keyBox, secretKey) }, text, fetch);
      const ctx = { chatId, risk, watches };
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const turn = await session.next(true);
        if (!turn.calls.length) return turn.text.trim() || null;
        session.appendResults(await Promise.all(turn.calls.map((call) => runTool(ctx, call))));
      }

      const final = await session.next(false);
      return final.calls.length ? null : final.text.trim() || null;
    } catch (error) {
      if (error instanceof ProviderError && error.rejectedKey) {
        return "Your LLM provider rejected the API key. Run /llm to check your setup.";
      }
      return null;
    }
  };
}
