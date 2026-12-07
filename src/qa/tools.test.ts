import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { criticalRisk, dangerRisk, FakeRiskService, MemoryWatchStore, okRisk } from "../bot/fakes.js";
import { findTool, toolInputSchema, tools } from "./tools.js";

async function context() {
  const chatId = 1;
  const risk = new FakeRiskService();
  const watches = new MemoryWatchStore();
  await watches.add({ chatId, authority: okRisk.authority, label: "Primary", demo: false, createdAt: 0 });
  await watches.add({ chatId, authority: dangerRisk.authority, label: "Risk Wallet", demo: false, createdAt: 1 });
  await watches.add({ chatId: 2, authority: criticalRisk.authority, label: "Other chat", demo: false, createdAt: 0 });
  return { chatId, risk, watches };
}

describe("Q&A tools", () => {
  it("registers analyze_risk with an optional watched wallet and supports explicit public lookups", async () => {
    const ctx = await context();
    const tool = tools.analyze_risk;
    expect(findTool("analyze_risk")).toBe(tool);
    expect(toolInputSchema(tool.input)).toMatchObject({ type: "object", properties: { wallet: { type: "string" } } });
    await expect(tool.run(ctx, {})).resolves.toMatchObject({ authority: okRisk.authority, stress: expect.any(Array) });
    await expect(tool.run(ctx, { wallet: "Risk Wallet" })).resolves.toMatchObject({ authority: dangerRisk.authority });
    await expect(tool.run({ risk: ctx.risk }, { wallet: criticalRisk.authority })).resolves.toMatchObject({ authority: criticalRisk.authority });
    await expect(tool.run({ risk: ctx.risk }, {})).rejects.toBeInstanceOf(ZodError);
  });

  it("defaults to the first watch and resolves a label or full address in the current chat", async () => {
    const ctx = await context();
    await expect(tools.get_account_risk.run(ctx, {})).resolves.toEqual(okRisk);
    await expect(tools.get_funding_summary.run(ctx, { wallet: " risk wallet " })).resolves.toEqual(dangerRisk.funding);
    await expect(tools.get_account_risk.run(ctx, { wallet: criticalRisk.authority })).resolves.toEqual(criticalRisk);
    await expect(tools.get_account_risk.run(ctx, { wallet: "Other chat" })).rejects.toThrow("couldn't find that wallet");
    await expect(tools.list_watched_wallets.run(ctx, {})).resolves.toEqual([
      { authority: okRisk.authority, label: "Primary", demo: false },
      { authority: dangerRisk.authority, label: "Risk Wallet", demo: false },
    ]);
  });

  it.each([
    { symbol: "SOL", pct: "-0.1" },
    { symbol: "SOL", pct: -10 },
    { symbol: "SOL", pct: Infinity },
    { symbol: "SOL", pct: NaN },
    { symbol: "", pct: 0.1 },
    { symbol: "SOL USD", pct: 0.1 },
    { symbol: "SOL", pct: 0.1, wallet: 123 },
    { symbol: "SOL", pct: 0.1, wallet: " " },
    { symbol: "SOL", pct: 0.1, extra: true },
  ])("rejects invalid inputs before invoking the risk service (%j)", async (args) => {
    const ctx = await context();
    const whatIf = vi.spyOn(ctx.risk, "whatIf");
    await expect(tools.simulate_price_shock.run(ctx, args)).rejects.toBeInstanceOf(ZodError);
    expect(whatIf).not.toHaveBeenCalled();
  });

  it("normalizes the ticker and passes through the signed fractional shock", async () => {
    const ctx = await context();
    const whatIf = vi.spyOn(ctx.risk, "whatIf");
    const result = await tools.simulate_price_shock.run(ctx, { symbol: " sol ", pct: -0.10, wallet: "Risk Wallet" });
    expect(whatIf).toHaveBeenCalledWith(dangerRisk.authority, [{ symbol: "SOL", pct: -0.10 }]);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });
});
