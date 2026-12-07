import { answerKeyword } from "./router.js";
import type { ToolContext } from "./tools.js";
import { WalletSelectionError } from "./wallets.js";

type QaContext = Pick<ToolContext, "chatId">;

/** Answers are plain English text. The delivery layer handles escaping. */
export interface QaEngine {
  answer(ctx: QaContext, text: string): Promise<string>;
}

/** An optional first pass can return null to defer to the keyword router. */
export type Answerer = (ctx: QaContext, text: string) => string | null | Promise<string | null>;

export function createKeywordQa(deps: Omit<ToolContext, "chatId"> & { answerer?: Answerer }): QaEngine {
  return {
    async answer(ctx, text) {
      try {
        const answer = await deps.answerer?.(ctx, text);
        if (answer != null) return answer;
      } catch {
        // Keep the keyword path available if an optional answerer fails.
      }

      try {
        return await answerKeyword({ ...ctx, risk: deps.risk, watches: deps.watches }, text);
      } catch (error) {
        if (error instanceof WalletSelectionError) return error.message;
        return "I couldn't load the Phoenix data for that question. Please try again in a moment.";
      }
    },
  };
}
