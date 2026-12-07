import { describe, expect, it, vi } from "vitest";
import { dangerRisk, FakeRiskService, MemoryWatchStore } from "../bot/fakes.js";
import { createKeywordQa } from "./index.js";
import { routeIntent, type Intent } from "./router.js";

const cases: [string, Intent][] = [
  ["which position is most at risk", { kind: "risk" }],
  ["posisi mana paling rawan", { kind: "risk" }],
  ["Which position is closest to liquidation?", { kind: "risk" }],
  ["apa risiko saya?", { kind: "risk" }],
  ["how much funding did I pay this week", { kind: "funding", period: "7d" }],
  ["berapa funding minggu ini", { kind: "funding", period: "7d" }],
  ["funding 24h", { kind: "funding", period: "24h" }],
  ["berapa funding hari ini", { kind: "funding", period: "24h" }],
  ["What's my net funding?", { kind: "funding", period: "both" }],
  ["what if SOL drops 10%", { kind: "shock", symbol: "SOL", pct: -0.10 }],
  ["kalau SOL turun 10%", { kind: "shock", symbol: "SOL", pct: -0.10 }],
  ["what if BTC pumps 5%", { kind: "shock", symbol: "BTC", pct: 0.05 }],
  ["jika btc naik 2,5 persen?", { kind: "shock", symbol: "BTC", pct: 0.025 }],
  ["What if $SOL −3.5%?", { kind: "shock", symbol: "SOL", pct: -0.035 }],
  ["what if ETH goes down by 12 percent", { kind: "shock", symbol: "ETH", pct: -0.12 }],
  ["am I safe", { kind: "safety" }],
  ["aman ga", { kind: "safety" }],
  ["aku aman nggak?", { kind: "safety" }],
  ["stress", { kind: "stress" }],
  ["stress test", { kind: "stress" }],
  ["How much should I add?", { kind: "stress" }],
  ["How do I get safe?", { kind: "stress" }],
  ["What if everything drops 10%?", { kind: "stress" }],
  ["berapa harus tambah", { kind: "stress" }],
  ["biar aman", { kind: "stress" }],
  ["kalau semua turun 10%", { kind: "stress" }],
  ["liquidation history", { kind: "liquidations" }],
  ["riwayat likuidasi", { kind: "liquidations" }],
  ["list my wallets", { kind: "wallets" }],
  ["daftar wallet saya", { kind: "wallets" }],
  ["hello there", { kind: "help" }],
];

describe("routeIntent", () => {
  it.each(cases)("routes %s", (input, expected) => {
    expect(routeIntent(input)).toEqual(expected);
  });
});

describe("createKeywordQa", () => {
  const ctx = { chatId: 42 };

  async function deps() {
    const watches = new MemoryWatchStore();
    await watches.add({ ...ctx, authority: dangerRisk.authority, demo: false, createdAt: dangerRisk.at });
    return { watches, risk: new FakeRiskService() };
  }

  it("answers in English with the risk, funding and price shock tool results", async () => {
    const services = await deps();
    const engine = createKeywordQa(services);
    const simulate = vi.spyOn(services.risk, "whatIf");
    await expect(engine.answer(ctx, "posisi mana paling rawan")).resolves.toContain("Most at risk is the SOL long.");
    await expect(engine.answer(ctx, "aman ga")).resolves.toContain("Account risk is DANGER. The margin buffer is $147.60.");
    await expect(engine.answer(ctx, "berapa funding minggu ini")).resolves.toBe("Over the last 7 days, you paid $18.50 in net funding.");
    await expect(engine.answer(ctx, "kalau SOL turun 10%")).resolves.toContain("Would cross liquidation thresholds for SOL.");
    expect(simulate).toHaveBeenCalledWith(dangerRisk.authority, [{ symbol: "SOL", pct: -0.10 }]);
    await expect(engine.answer(ctx, "riwayat likuidasi")).resolves.toContain("Phoenix returned no liquidation history");
  });

  it("falls through to the keyword router when an optional answerer declines or fails", async () => {
    const answerer = vi.fn().mockResolvedValueOnce("First pass").mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("Unavailable"));
    const engine = createKeywordQa({ ...await deps(), answerer });
    await expect(engine.answer(ctx, "am I safe")).resolves.toBe("First pass");
    await expect(engine.answer(ctx, "am I safe")).resolves.toContain("Account risk is DANGER");
    await expect(engine.answer(ctx, "hello")).resolves.toContain("What if SOL drops 10%?");
  });

  it("answers a safety target question using the plan and 2σ scenario", async () => {
    const services = await deps();
    const engine = createKeywordQa(services);
    const analysis = await services.risk.analyze(dangerRisk.authority);
    analysis.stress[1]!.liquidated = ["SOL"];
    const analyze = vi.spyOn(services.risk, "analyze").mockResolvedValue(analysis);
    await expect(engine.answer(ctx, "berapa harus tambah biar aman")).resolves.toBe(
      "Target WATCH for SOL. Add $142.50 USDC, or close 35% of SOL (before fees).\n"
      + "2σ against every position · CRITICAL · buffer $27.00 · liq SOL",
    );
    expect(analyze).toHaveBeenCalledExactlyOnceWith(dangerRisk.authority);
  });

  it("gives onboarding help when a question needs a wallet and the chat has no watches", async () => {
    const engine = createKeywordQa(await deps());
    await expect(engine.answer({ chatId: 43 }, "am I safe")).resolves.toContain("Use /watch <address> or try /demo.");
  });
});
