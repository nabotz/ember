import { describe, expect, it } from "vitest";
import type { CardInput } from "../core/ports.js";
import type { PositionRisk } from "../core/types.js";
import { createCardRenderer, riskCardSvg } from "./card.js";

const at = Date.UTC(2026, 11, 7, 14, 12);
const position: PositionRisk = {
  symbol: "SOL",
  side: "long",
  subaccountIndex: 0,
  size: 50,
  entryPrice: 52,
  markPrice: 49.42,
  notionalUsd: 2471,
  unrealizedPnlUsd: -129,
  liquidationPrice: 45.17,
  distancePct: 0.086,
  distanceSigma: 1.4,
  vol24h: 0.0614,
  level: "danger",
};

const input: CardInput = {
  demo: false,
  history: { SOL: [{ t: at - 1000, price: 55 }, { t: at - 500, price: 52 }] },
  risk: {
    authority: "Cnu75ynT1caF455m4hxnc7zdVWqeRk6b4Cwkqrq3WX8o",
    at,
    riskTier: "safe",
    level: "danger",
    equityUsd: 1592,
    bufferUsd: 298,
    positions: [position],
    funding: { last24hUsd: -2.19, last7dUsd: -8, byMarket: [], projectedDailyUsd: -4, daysToEatBuffer: 74.5 },
    maintenanceMarginUsd: 82,
  },
};

function withPosition(p: PositionRisk): CardInput {
  return { ...input, risk: { ...input.risk, positions: [p] } };
}

describe("riskCardSvg", () => {
  it("shows the wallet, level, market, liquidation price, distance, and account summary", () => {
    const svg = riskCardSvg(input);
    for (const label of ["Cnu7…WX8o", "DANGER", "SOL-PERP", "LIQ $45.17", "8.6% to liquidation · 1.4σ",
      "$1,592.00", "paid", "Funding alone eats the buffer in ~74.5 days", "14:12 UTC", "last 48h"]) {
      expect(svg).toContain(label);
    }
    expect(svg).not.toContain("DEMO");
  });

  it("uses the percent ladder when sigma is null and draws the flat placeholder without history", () => {
    const svg = riskCardSvg({ ...withPosition({ ...position, distanceSigma: null }), history: {} });
    expect(svg).toContain("8.6% to liquidation");
    expect(svg).toContain("Percent of mark");
    expect(svg).toContain("No price history");
    expect(svg).toContain("LIQ $45.17");
    expect(svg).not.toContain("σ");
  });

  it("shows a demo liquidation alert and a past-liquidation readout", () => {
    const crossed = { ...position, distancePct: -0.019, distanceSigma: -0.3 };
    const demo = { ...withPosition(crossed), demo: true };
    const { risk } = demo;
    const svg = riskCardSvg({
      ...demo,
      alert: { risk, authority: risk.authority, at, kind: "liquidated", level: "critical", previousLevel: "danger", position: crossed },
    });
    expect(svg).toContain("DEMO · simulated path");
    expect(svg).toContain("scenario replay");
    expect(svg).not.toContain("last 48h");
    expect(svg).toContain("LIQUIDATION DETECTED");
    expect(svg).toContain("SOL long · PAST LIQUIDATION");
  });

  it("preserves both levels on a recovery alert", () => {
    const { risk } = input;
    const svg = riskCardSvg({
      ...input,
      alert: { risk, authority: risk.authority, at, kind: "level_down", level: "danger", previousLevel: "critical", position },
    });
    expect(svg).toContain("RISK EASED · CRITICAL → DANGER");
  });

  it("shows an account summary without positions and escapes XML in wallet labels", () => {
    const svg = riskCardSvg({ ...input, label: "Desk <A&B>", risk: { ...input.risk, positions: [] } });
    expect(svg).toContain("No open positions");
    expect(svg).toContain("Desk &lt;A&amp;B&gt;");
    expect(svg).toContain("Margin buffer");
    expect(svg).not.toContain("Mark price history");
  });

  it("omits non-finite inputs from the text and chart geometry", () => {
    const invalid = withPosition({
      ...position, markPrice: NaN, liquidationPrice: Infinity, size: Infinity, distancePct: Infinity, distanceSigma: NaN,
    });
    const svg = riskCardSvg({
      ...invalid,
      history: { SOL: [{ t: at, price: Infinity }, { t: NaN, price: 43 }] },
      risk: {
        ...invalid.risk, at: Infinity, equityUsd: NaN, bufferUsd: -Infinity,
        funding: { ...invalid.risk.funding, last24hUsd: NaN, daysToEatBuffer: Infinity },
      },
    });
    expect(svg).toContain("—");
    expect(svg).not.toMatch(/NaN|Infinity/);
  });
});

describe("createCardRenderer", () => {
  it("renders a 1080×1350 PNG", async () => {
    const png = Buffer.from(await createCardRenderer().riskCard(input));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(png.readUInt32BE(16)).toBe(1080);
    expect(png.readUInt32BE(20)).toBe(1350);
  });
});
