import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AlertEvent, LiquidationEvent } from "../core/types.js";
import { criticalRisk, dangerRisk, okRisk } from "./fakes.js";
import { formatAlert, formatFunding, formatLiquidations, formatRiskCaption, formatRiskCard, formatWhatIf } from "./format.js";

describe("Telegram formatters", () => {
  it("uses a neutral layout, a level dot, and proportional 10-cell distance bars", () => {
    expect(formatRiskCard(dangerRisk, "<Main & Demo>")).toBe([
      "<b>Ember</b> · &lt;Main &amp; Demo&gt;",
      "",
      "🟠 <b>DANGER</b>",
      "Equity <code>$192.60</code> · Buffer <code>$147.60</code>",
      "",
      "<b>SOL</b> long <code>10</code>",
      "Mark <code>180.00</code> · Liq <code>165.24</code>",
      "<code>▮▮▮▮▯▯▯▯▯▯</code> · <code>8.2% · 1.9σ</code>",
      "<b>ANT</b> short <code>1.74</code>",
      "Mark <code>118.87</code> · Liq <code>214.01</code>",
      "<code>▮▮▮▮▮▮▮▮▮▮</code> · <code>80.0% · 20.0σ</code>",
      "",
      "<i>Phoenix · Read-only</i>",
    ].join("\n"));
  });

  it("shows an at-most-12-cell monospace sparkline and omits it for an empty path", () => {
    const path = Array.from({ length: 24 }, (_, price) => ({ t: price * 60_000, price }));
    const withHistory = formatRiskCard(dangerRisk, undefined, { SOL: path, ANT: [] });
    expect(withHistory).toMatch(/Mark <code>180\.00<\/code> <code>▁[▁▂▃▄▅▆▇█]{10}█<\/code> · Liq/u);
    expect(withHistory).toContain("Mark <code>118.87</code> · Liq");
    expect(formatRiskCard(dangerRisk)).not.toMatch(/[▁▂▃▄▅▆▇█]/u);
    expect(formatRiskCard(dangerRisk, undefined, { SOL: path.slice(0, 1) })).toContain("<code>▄</code>");
  });

  it("flags a missing stop-loss only when Phoenix explicitly reports false", () => {
    const [closest, second] = dangerRisk.positions;
    const account = {
      ...dangerRisk,
      positions: [{ ...closest!, hasStopLoss: false }, { ...second!, hasStopLoss: true }, { ...second!, symbol: "BTC" }],
    };
    const card = formatRiskCard(account);
    expect(card).toContain("<b>SOL</b> long <code>10</code> · no stop-loss");
    expect(card.match(/no stop-loss/gu)).toHaveLength(1);
    expect(formatRiskCaption(account)).toContain("no stop-loss");
    expect(formatRiskCaption(dangerRisk)).not.toContain("no stop-loss");
  });

  it("shows negative distances and uses the sigma scale when percent distance is unavailable", () => {
    const position = { ...criticalRisk.positions[0]!, distancePct: -0.023, distanceSigma: -0.6 };
    const card = formatRiskCard({ ...criticalRisk, positions: [position, { ...position, distancePct: null, distanceSigma: 2 }] });
    expect(card).toContain("🔴 <b>CRITICAL</b>");
    expect(card).toContain("<code>▯▯▯▯▯▯▯▯▯▯</code> · <code>−2.3% · −0.6σ</code>");
    expect(card).toContain("<code>▮▮▮▮▮▯▯▯▯▯</code> · <code>2.0σ</code>");
    for (const [level, dot] of [["ok", "🟢"], ["watch", "🔵"], ["warning", "🟡"], ["danger", "🟠"], ["critical", "🔴"]] as const) {
      expect(formatRiskCard({ ...criticalRisk, level })).toContain(`${dot} <b>${level.toUpperCase()}</b>`);
    }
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
    expect(formatRiskCard(okRisk)).toContain("<b>Ember</b> · Cnu7…WX8o\n\n🟢 <b>OK</b>");
  });

  it("handles missing liquidation data and caps the position list", () => {
    const position = { ...dangerRisk.positions[0]!, liquidationPrice: null, distancePct: null, distanceSigma: null };
    const card = formatRiskCard({ ...dangerRisk, positions: Array.from({ length: 8 }, () => position) });
    expect(card).toContain("Mark <code>180.00</code> · Liq <code>—</code>\n<code>▯▯▯▯▯▯▯▯▯▯</code> · <code>—</code>");
    expect(card).toContain("+5 more positions");
    expect(card.split("\n").length).toBeLessThanOrEqual(18);
    expect(formatRiskCard({ ...okRisk, positions: [] })).toContain("No open positions.");
    expect(card).not.toContain("σ");
    const noVol = formatRiskCard({ ...dangerRisk, positions: [{ ...dangerRisk.positions[0]!, distanceSigma: null }] });
    expect(noVol).toContain("<code>8.2%</code>");
    expect(noVol).not.toContain("σ");
  });

  it("uses net funding signs and includes the projected burn only when available", () => {
    expect(formatFunding(dangerRisk, dangerRisk.funding)).toContain([
      "Net 24h · <code>$2.25</code> paid",
      "Net 7d · <code>$18.50</code> paid",
      "Projected / day · <code>$3.60</code> paid",
      "Buffer lasts ~<code>41</code> days at this rate",
    ].join("\n"));
    expect(formatFunding(okRisk, okRisk.funding)).toContain("Net 24h · <code>$0.04</code> received");
    expect(formatFunding(okRisk, okRisk.funding)).not.toContain("Buffer lasts");
  });

  it("formats a critical alert and simulated liquidation", () => {
    const event: AlertEvent = {
      authority: criticalRisk.authority, at: criticalRisk.at, kind: "level_up", level: "critical",
      previousLevel: "danger", position: criticalRisk.positions[0], risk: criticalRisk,
    };
    expect(formatAlert(event, "Demo")).toContain("<b>Ember</b> · Demo\n\n<b>Risk increased</b>\nDANGER → 🔴 <b>CRITICAL</b>");
    expect(formatAlert({ ...event, kind: "level_down", level: "warning" })).toContain("<b>Risk eased</b>\nDANGER → 🟡 <b>WARNING</b>");
    expect(formatRiskCaption(criticalRisk, "<Demo>", undefined, event)).toContain("<b>Ember</b> · &lt;Demo&gt;\n\n🔴 <b>CRITICAL</b>\nRisk increased");
    const shock = formatWhatIf({ shocks: [{ symbol: "SOL", pct: -0.10 }], before: dangerRisk, after: criticalRisk, liquidated: ["SOL"] });
    expect(shock).toContain("<b>What-if</b> · SOL <code>−10%</code>");
    expect(shock).toContain("Buffer <code>$147.60</code> → <code>-$32.40</code>");
    expect(shock).toContain("SOL liq distance <code>8.2% · 1.9σ</code> → <code>0.0% · 0.0σ</code>");
    expect(shock).toContain("Crosses liquidation threshold · SOL");
  });

  it("shows recorded liquidation events with UTC dates and a shortened signature", () => {
    const raw = JSON.parse(readFileSync(new URL("../../fixtures/live/liquidation-history.json", import.meta.url), "utf8"));
    const history: LiquidationEvent[] = raw.data.map((event: LiquidationEvent) => ({ ...event, timestamp: event.timestamp * 1000 }));
    const formatted = formatLiquidations(okRisk, history);
    expect(formatted).toContain("<b>Liquidations</b>\n2026-08-13 UTC · <b>BTC</b>");
    expect(formatted).toContain("market order · liquidatee · <code>3sNK…tpy5</code>");
    expect(formatLiquidations(okRisk, [])).toContain("No liquidation history.");
  });
});
