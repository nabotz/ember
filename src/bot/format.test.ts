import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AlertEvent, LiquidationEvent } from "../core/types.js";
import { criticalRisk, dangerRisk, okRisk } from "./fakes.js";
import { formatAlert, formatFunding, formatLiquidations, formatRiskCard, formatWhatIf } from "./format.js";

describe("Telegram formatters", () => {
  it("shows a compact risk card with the adverse move's direction", () => {
    expect(formatRiskCard(dangerRisk, "<Main & Demo>")).toBe([
      "🟠 <b>Danger</b> · &lt;Main &amp; Demo&gt; · <code>9Nos…GQHN</code>",
      "Equity $192.60 · Buffer $147.60",
      "🟠 <b>Long 10 SOL</b> · Cross",
      "Mark $180.00 · Liq $165.24",
      "−8.2% to liq (1.9σ)",
      "🟢 <b>Short 1.74 ANT</b> · Cross",
      "Mark $118.87 · Liq $214.01",
      "+80.0% to liq (20.0σ)",
    ].join("\n"));
  });

  it("uses the real ANT fixture values in the all-ok sample", () => {
    const trader = JSON.parse(readFileSync(new URL("../../fixtures/live/trader-state.json", import.meta.url), "utf8"));
    const mark = JSON.parse(readFileSync(new URL("../../fixtures/live/mark-price.ANT.json", import.meta.url), "utf8"));
    const account = trader.snapshot.subaccounts[0];
    expect(okRisk.authority).toBe(trader.authority);
    expect(okRisk.positions[0]).toMatchObject({
      entryPrice: Number(account.positions[0].entryPriceUsd),
      liquidationPrice: Number(account.margin.positions.ANT.liquidationPrice.ui),
      markPrice: mark.markPrice.price,
    });
    expect(formatRiskCard(okRisk)).toContain("🟢 <b>OK</b> · <code>Cnu7…WX8o</code>");
  });

  it("handles missing liquidation data and caps the position list", () => {
    const position = { ...dangerRisk.positions[0]!, liquidationPrice: null, distancePct: null, distanceSigma: null };
    const card = formatRiskCard({ ...dangerRisk, positions: Array.from({ length: 8 }, () => position) });
    expect(card).toContain("Mark $180.00 · Liq —\nLiquidation distance unavailable");
    expect(card).toContain("… and 5 more positions.");
    expect(card.split("\n").length).toBeLessThan(15);
    expect(formatRiskCard({ ...okRisk, positions: [] })).toContain("No open positions.");
    expect(card).not.toContain("σ");
    const noVol = formatRiskCard({ ...dangerRisk, positions: [{ ...dangerRisk.positions[0]!, distanceSigma: null }] });
    expect(noVol).toContain("−8.2% to liq");
    expect(noVol).not.toContain("σ");
  });

  it("uses net funding signs and includes the projected burn only when available", () => {
    expect(formatFunding(dangerRisk.funding)).toContain([
      "Net 24h · $2.25 paid",
      "Net 7d · $18.50 paid",
      "Projected per day · $3.60 paid",
      "At this rate, funding alone eats your margin buffer in ~41 days.",
    ].join("\n"));
    expect(formatFunding(okRisk.funding)).toContain("Net 24h · $0.04 received");
    expect(formatFunding(okRisk.funding)).not.toContain("your margin buffer");
  });

  it("formats a critical alert and simulated liquidation", () => {
    const event: AlertEvent = {
      authority: criticalRisk.authority, at: criticalRisk.at, kind: "level_up", level: "critical",
      previousLevel: "danger", position: criticalRisk.positions[0], risk: criticalRisk,
    };
    expect(formatAlert(event, "Demo")).toContain("🔴 <b>Risk increased</b>");
    expect(formatAlert(event, "Demo")).toContain("Danger → Critical");
    expect(formatAlert({ ...event, kind: "level_down", level: "warning" })).toContain("🟡 <b>Risk eased</b>");
    const shock = formatWhatIf({ shocks: [{ symbol: "SOL", pct: -0.10 }], before: dangerRisk, after: criticalRisk, liquidated: ["SOL"] });
    expect(shock).toContain("<b>What if</b> · SOL −10%");
    expect(shock).toContain("Margin buffer $147.60 → -$32.40");
    expect(shock).toContain("Would cross liquidation thresholds for <b>SOL</b>.");
  });

  it("shows recorded liquidation events with UTC dates and a shortened signature", () => {
    const raw = JSON.parse(readFileSync(new URL("../../fixtures/live/liquidation-history.json", import.meta.url), "utf8"));
    const history: LiquidationEvent[] = raw.data.map((event: LiquidationEvent) => ({ ...event, timestamp: event.timestamp * 1000 }));
    const formatted = formatLiquidations(history);
    expect(formatted).toContain("<b>Latest liquidation events</b>\n• 2026-08-13 UTC · <b>BTC</b>");
    expect(formatted).toContain("market order · liquidatee · <code>3sNK…tpy5</code>");
    expect(formatLiquidations([])).toBe("Phoenix returned no liquidation history for this wallet.");
  });
});
