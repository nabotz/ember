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
  it("leads with distance to liquidation and shows mark, liq and PnL", () => {
    const svg = riskCardSvg(input);
    for (const t of ["EMBER", "Cnu7…WX8o", "DANGER", "SOL-PERP", "LONG 50", "8.6%", "to liquidation · 1.4× daily move", "$49.42", "$45.17", "−$129.00"]) {
      expect(svg).toContain(t);
    }
    expect(svg).not.toContain("DEMO");
  });

  it("omits sigma when unknown and still draws the liquidation line without history", () => {
    const svg = riskCardSvg({ ...withPosition({ ...position, distanceSigma: null }), history: {} });
    expect(svg).toContain("to liquidation</text>");
    expect(svg).not.toContain("daily move");
    expect(svg).toContain("stroke-dasharray");
  });

  it("marks demo cards and shows alert transitions in the header", () => {
    const alert = { authority: "demo:1", at, kind: "level_up" as const, level: "critical" as const, previousLevel: "danger" as const, risk: input.risk, position };
    const svg = riskCardSvg({ ...input, demo: true, alert });
    expect(svg).toContain("DEMO");
    expect(svg).toContain("DANGER → CRITICAL");
    const liq = riskCardSvg({ ...input, alert: { ...alert, kind: "liquidated" } });
    expect(liq).toContain("LIQUIDATED");
  });

  it("says when mark is past liquidation", () => {
    const svg = riskCardSvg(withPosition({ ...position, distancePct: -0.01, level: "critical" }));
    expect(svg).toContain("Past liq");
  });

  it("handles a wallet with no positions and escapes labels", () => {
    const svg = riskCardSvg({ ...input, label: "Desk <A&B>", risk: { ...input.risk, positions: [] } });
    expect(svg).toContain("No open positions");
    expect(svg).toContain("Desk &lt;A&amp;B&gt;");
    expect(svg).toContain("Equity");
  });

  it("never prints NaN or Infinity", () => {
    const svg = riskCardSvg(withPosition({
      ...position,
      markPrice: Number.NaN,
      liquidationPrice: Number.POSITIVE_INFINITY,
      distancePct: Number.NaN,
      unrealizedPnlUsd: Number.NaN,
    }));
    expect(svg).toContain("—");
    expect(svg).not.toMatch(/NaN|Infinity/);
  });
});

describe("createCardRenderer", () => {
  it("renders a 1200×675 PNG", async () => {
    const png = Buffer.from(await createCardRenderer().riskCard(input));
    expect(png.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(png.readUInt32BE(16)).toBe(1200);
    expect(png.readUInt32BE(20)).toBe(675);
  });
});
