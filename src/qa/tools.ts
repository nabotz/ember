import { z } from "zod";
import type { RiskService } from "../core/ports.js";
import { resolveWallet, type WalletContext } from "./wallets.js";

export type ToolContext = WalletContext & { risk: RiskService };

const walletInput = z.strictObject({
  wallet: z.string().trim().min(1).optional().describe("Watched wallet label or Solana address. Defaults to the first watch."),
});

export const priceShockInput = walletInput.extend({
  symbol: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9._-]*$/u),
  pct: z.number().min(-1).describe("Signed fraction of the price, such as -0.10 for a 10% drop."),
});

function defineTool<Name extends string, Input extends z.ZodType, Result>(
  name: Name,
  description: string,
  input: Input,
  execute: (ctx: ToolContext, args: z.output<Input>) => Promise<Result>,
) {
  return {
    name,
    description,
    input,
    async run(ctx: ToolContext, args: unknown): Promise<Result> {
      return execute(ctx, input.parse(args));
    },
  };
}

export const tools = {
  get_account_risk: defineTool(
    "get_account_risk",
    "Get liquidation risk and open positions for a Phoenix wallet, with the riskiest position first.",
    walletInput,
    async (ctx, { wallet }) => ctx.risk.getRisk((await resolveWallet(ctx, wallet)).authority),
  ),
  get_funding_summary: defineTool(
    "get_funding_summary",
    "Get net funding for the last 24 hours and 7 days and the projected daily amount.",
    walletInput,
    async (ctx, { wallet }) => ctx.risk.getFunding((await resolveWallet(ctx, wallet)).authority),
  ),
  simulate_price_shock: defineTool(
    "simulate_price_shock",
    "Simulate one market price move and show its effect on margin and liquidation risk.",
    priceShockInput,
    async (ctx, { wallet, symbol, pct }) => ctx.risk.whatIf(
      (await resolveWallet(ctx, wallet)).authority,
      [{ symbol, pct }],
    ),
  ),
  get_liquidation_history: defineTool(
    "get_liquidation_history",
    "Get historical liquidation events for a Phoenix wallet.",
    walletInput,
    async (ctx, { wallet }) => ctx.risk.getLiquidations((await resolveWallet(ctx, wallet)).authority),
  ),
  list_watched_wallets: defineTool(
    "list_watched_wallets",
    "List wallets watched by the current Telegram chat.",
    z.strictObject({}),
    async ({ chatId, watches }) => (await watches.listByChat(chatId)).map(({ authority, label, demo }) => ({
      authority,
      label: label ?? null,
      demo,
    })),
  ),
};
