import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RiskService } from "../core/ports.js";
import type { AccountRisk, PositionRisk } from "../core/types.js";
import { JsonKvStore } from "../store/json-kv-store.js";
import { createRadar } from "./radar.js";

const seed = JSON.parse(await readFile(new URL("../../fixtures/radar-seed.json", import.meta.url), "utf8")) as
  [string, string, string, string, string, string, string, ...string[]];
const [close, far, past, empty, fails, unknown, newest] = seed;
const start = 1_000;
let dir: string;
let walletsStore: JsonKvStore<{ firstSeen: number; lastSeen: number }>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ember-radar-"));
  walletsStore = new JsonKvStore(join(dir, "radar-wallets.json"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

function position(distancePct: number | null): PositionRisk {
  return {
    subaccountIndex: 0, symbol: "SOL", side: "long", size: 1, entryPrice: 100, markPrice: 100,
    notionalUsd: 100, unrealizedPnlUsd: 0, liquidationPrice: distancePct === null ? null : 100 * (1 - distancePct),
    distancePct, distanceSigma: null, vol24h: null, level: "danger",
  };
}

function account(authority: string, ...positions: PositionRisk[]): AccountRisk {
  return {
    authority, at: start, riskTier: "atRisk", level: "danger", equityUsd: 10,
    bufferUsd: 3, maintenanceMarginUsd: 2, positions,
    funding: { last24hUsd: 0, last7dUsd: 0, byMarket: [], projectedDailyUsd: 0, daysToEatBuffer: null },
  };
}

function riskService(lookup = async (authority: string) => account(authority, position(0.01))) {
  return {
    getRisk: vi.fn(lookup), getFunding: vi.fn(), whatIf: vi.fn(), getLiquidations: vi.fn(), getPriceHistory: vi.fn(async () => []), analyze: vi.fn(),
  } satisfies RiskService;
}

describe("Liquidation Radar", () => {
  it("ranks past-liquidation positions first, then the smallest distance, skipping unrankable wallets", async () => {
    const closest = position(0.012);
    const data = new Map([
      [far, account(far, position(0.1))],
      [close, account(close, position(0.2), closest, position(null))],
      [past, account(past, position(0.003), position(-0.02))],
      [empty, account(empty)],
      [unknown, account(unknown, position(null))],
    ]);
    const risk = riskService(async (authority) => {
      const row = data.get(authority);
      if (!row) throw new Error("Phoenix timed out");
      return row;
    });
    const log = vi.fn();
    const radar = createRadar({ risk, walletsStore, seed: [far, close, empty, past, fails, unknown], log });

    const ranked = await radar.top(5);
    expect(ranked.map(({ authority }) => authority)).toEqual([past, close, far]);
    expect(ranked[1]).toEqual({ authority: close, level: "danger", riskTier: "atRisk", closest, positionsCount: 3, equityUsd: 10, at: start });
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Phoenix timed out"));
  });

  it("coalesces concurrent taps, bounds risk lookups, and caches the full ranking for 60 seconds", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    let active = 0;
    let peak = 0;
    const risk = riskService(async (authority) => {
      peak = Math.max(peak, ++active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      active--;
      return account(authority, position(0.01));
    });
    const radar = createRadar({ risk, walletsStore, seed: [close, far, past], concurrency: 2 });

    const [one, two] = await Promise.all([radar.top(1), radar.top(2)]);
    expect(one).toEqual(two.slice(0, 1));
    expect(peak).toBe(2);
    expect(risk.getRisk).toHaveBeenCalledTimes(3);

    clock.mockReturnValue(start + 59_999);
    expect(await radar.top(3)).toHaveLength(3);
    expect(risk.getRisk).toHaveBeenCalledTimes(3);
    clock.mockReturnValue(start + 60_000);
    // Expired: answered instantly from the stale ranking while a re-rank runs in the background.
    expect(await radar.top(1)).toEqual(one);
    await vi.waitFor(() => expect(risk.getRisk).toHaveBeenCalledTimes(6));
  });

  it("accumulates discoveries across refreshes and persists first and last seen times", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const discover = vi.fn<() => Promise<string[]>>()
      .mockResolvedValueOnce([far, past, far])
      .mockResolvedValueOnce([far, newest]);
    const risk = riskService();
    const radar = createRadar({ risk, walletsStore, seed: [close, far], discover });

    await radar.refreshNow();
    expect((await radar.top(5)).map(({ authority }) => authority)).toEqual([far, past, close]);
    clock.mockReturnValue(start + 2_000);
    await radar.refreshNow();
    expect((await radar.top(5)).map(({ authority }) => authority)).toEqual([far, newest, past, close]);

    const reopened = new JsonKvStore<{ firstSeen: number; lastSeen: number }>(walletsStore.filePath);
    await expect(reopened.get(far)).resolves.toEqual({ firstSeen: start, lastSeen: start + 2_000 });
    await expect(reopened.get(past)).resolves.toEqual({ firstSeen: start, lastSeen: start });
    await expect(reopened.get(newest)).resolves.toEqual({ firstSeen: start + 2_000, lastSeen: start + 2_000 });
  });

  it("caps the sweep to the most recently seen wallets and keeps the rest on disk", async () => {
    await walletsStore.set(far, { firstSeen: 1, lastSeen: 2 });
    await walletsStore.set(past, { firstSeen: 1, lastSeen: 3 });
    await walletsStore.set(newest, { firstSeen: 1, lastSeen: 4 });
    const risk = riskService();
    const radar = createRadar({ risk, walletsStore, seed: [close, newest], maxWallets: 2 });

    expect((await radar.top(5)).map(({ authority }) => authority)).toEqual([newest, past]);
    expect(risk.getRisk.mock.calls).toEqual([[newest, { funding: false }], [past, { funding: false }]]);
    expect(await walletsStore.keys()).toEqual([far, past, newest]);
  });

  it("logs discovery failures, retries on the background interval, and stops scheduling", async () => {
    vi.useFakeTimers();
    const discover = vi.fn<() => Promise<string[]>>().mockRejectedValue(new Error("RPC throttled"));
    const log = vi.fn();
    const radar = createRadar({ risk: riskService(), walletsStore, seed: [close], discover, refreshMs: 30_000, log });

    try {
      radar.start();
      radar.start();
      await expect(radar.refreshNow()).resolves.toBeUndefined();
      expect(discover).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(discover).toHaveBeenCalledTimes(2);
      expect(log.mock.calls).toEqual([
        [expect.stringContaining("RPC throttled")], [expect.stringContaining("RPC throttled")],
      ]);
      expect(await radar.top(5)).toMatchObject([{ authority: close }]);
    } finally {
      radar.stop();
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(discover).toHaveBeenCalledTimes(2);
  });
});
