import { describe, expect, it } from "vitest";
import { marketFundingFromSeries } from "./markets.js";

describe("marketFundingFromSeries", () => {
  it("takes the latest rate, a 24-point mean, and annualizes", () => {
    const points = Array.from({ length: 30 }, (_, i) => ({
      timestamp: 1_000 + i * 3600,
      markPrice: "100",
      fundingAmountPerUnit: String(i < 6 ? 1 : 0.001), // 1% then 0.001% per hour at mark 100
      fundingRate: "999", // ignored: inconsistent upstream
    }));
    const [m] = marketFundingFromSeries([{ symbol: "SOL", points: points.reverse() }]);
    expect(m!.ratePctHourly).toBeCloseTo(0.001);
    expect(m!.avg24hPctHourly).toBeCloseTo(0.001);
    expect(m!.aprPct).toBeCloseTo(0.001 * 24 * 365);
    expect(m!.markPrice).toBe(100);
    expect(m!.at).toBe((1_000 + 29 * 3600) * 1000);
  });

  it("skips markets with no usable points", () => {
    expect(marketFundingFromSeries([{ symbol: "X", points: [] }, { symbol: "Y", points: [{ timestamp: 1, markPrice: "0", fundingAmountPerUnit: "NaN" }] }])).toEqual([]);
  });
});
