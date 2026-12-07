import { z } from "zod";
import type { RiskService } from "../core/ports.js";
import { isWalletAddress, resolveWallet, type WalletContext } from "./wallets.js";

export type ToolContext = WalletContext & { risk: RiskService };
type RegistryContext = ToolContext | { risk: RiskService; watches?: undefined };

export const publicWalletInput = z.string().trim().refine(
  (value) => isWalletAddress(value) || /^demo:\d+$/u.test(value),
  "Enter a Solana wallet address or a demo address such as demo:1.",
).describe("Required Solana wallet address or demo address such as demo:1.");

const walletInput = z.strictObject({
  wallet: z.string().trim().min(1).optional().describe("Watched wallet label or Solana address. Defaults to the first watch."),
});

export const priceShockInput = walletInput.extend({
  symbol: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9._-]*$/u),
  pct: z.number().min(-1).describe("Signed fraction of the price, such as -0.10 for a 10% drop."),
});

async function resolveAuthority(ctx: RegistryContext, selector?: string): Promise<string> {
  if (!ctx.watches) return publicWalletInput.parse(selector);
  return (await resolveWallet(ctx, selector)).authority;
}

function defineTool<Name extends string, Input extends z.ZodType, Result>(
  name: Name,
  description: string,
  input: Input,
  execute: (ctx: RegistryContext, args: z.output<Input>) => Promise<Result>,
) {
  return {
    name,
    description,
    input,
    async run(ctx: RegistryContext, args: unknown): Promise<Result> {
      return execute(ctx, input.parse(args));
    },
  };
}

export const tools = {
  get_account_risk: defineTool(
    "get_account_risk",
    "Get liquidation risk and open positions for a Phoenix wallet, with the riskiest position first.",
    walletInput,
    async (ctx, { wallet }) => ctx.risk.getRisk(await resolveAuthority(ctx, wallet)),
  ),
  get_funding_summary: defineTool(
    "get_funding_summary",
    "Get net funding for the last 24 hours and 7 days and the projected daily amount.",
    walletInput,
    async (ctx, { wallet }) => ctx.risk.getFunding(await resolveAuthority(ctx, wallet)),
  ),
  simulate_price_shock: defineTool(
    "simulate_price_shock",
    "Simulate one market price move and show its effect on margin and liquidation risk.",
    priceShockInput,
    async (ctx, { wallet, symbol, pct }) => ctx.risk.whatIf(
      await resolveAuthority(ctx, wallet),
      [{ symbol, pct }],
    ),
  ),
  analyze_risk: defineTool(
    "analyze_risk",
    "Run portfolio stress scenarios and get the collateral or position reduction needed to reach the safety target, funding drift, correlations and exposure.",
    walletInput,
    async (ctx, { wallet }) => ctx.risk.analyze(await resolveAuthority(ctx, wallet)),
  ),
  get_liquidation_history: defineTool(
    "get_liquidation_history",
    "Get historical liquidation events for a Phoenix wallet.",
    walletInput,
    async (ctx, { wallet }) => ctx.risk.getLiquidations(await resolveAuthority(ctx, wallet)),
  ),
  list_watched_wallets: defineTool(
    "list_watched_wallets",
    "List wallets watched by the current Telegram chat.",
    z.strictObject({}),
    async (ctx) => {
      if (!ctx.watches) return [];
      return (await ctx.watches.listByChat(ctx.chatId)).map(({ authority, label, demo }) => ({
        authority,
        label: label ?? null,
        demo,
      }));
    },
  ),
};

export function findTool(name: string) {
  return Object.hasOwn(tools, name) ? tools[name as keyof typeof tools] : undefined;
}

export function toolInputSchema(input: z.ZodObject) {
  const { $schema, ...schema } = z.toJSONSchema(input, { target: "draft-7", io: "input" });
  return { ...schema, type: "object" as const };
}
