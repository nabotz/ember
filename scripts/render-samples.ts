import { mkdir, writeFile } from "node:fs/promises";
import antCandles from "../fixtures/live/candles-1h.ANT.json" with { type: "json" };
import solCandles from "../fixtures/live/candles-1h.SOL.json" with { type: "json" };
import funding from "../fixtures/live/funding-hourly.json" with { type: "json" };
import markets from "../fixtures/live/markets.json" with { type: "json" };
import meta from "../fixtures/live/meta.json" with { type: "json" };
import trader from "../fixtures/live/trader-state.json" with { type: "json" };
import type { CardInput } from "../src/core/ports.js";
import type { AlertEvent, PriceShock } from "../src/core/types.js";
import {
  lotDecimalsFromMarkets,
  normalizeCandles,
  normalizeFunding,
  normalizeTraderState,
  type RawTraderState,
} from "../src/data/normalize.js";
import { createReplay, SOL_FLUSH } from "../src/data/replay-source.js";
import { createCardRenderer } from "../src/render/card.js";
import { assessRisk } from "../src/risk/engine.js";
import { createRiskService } from "../src/risk/service.js";
import { realizedVol24h } from "../src/risk/volatility.js";

const HOUR = 3_600_000;
const capturedAt = Date.parse(meta.capturedAt);
const output = new URL("../docs/cards/", import.meta.url);
const renderer = createCardRenderer();

function demoRun(scenario = SOL_FLUSH) {
  let clock = capturedAt;
  const { source, demo } = createReplay({ scenario, clock: () => clock });
  const authority = demo.start(1);
  const service = createRiskService(source);
  return async (seconds: number, shocks?: PriceShock[]): Promise<CardInput> => {
    clock = capturedAt + seconds * 1000;
    const risk = shocks
      ? (await service.whatIf(authority, shocks)).after
      : await service.getRisk(authority);
    const history = await Promise.all(risk.positions.map(async ({ symbol }) =>
      [symbol, await service.getPriceHistory(authority, symbol)] as const
    ));
    return { risk, label: "SOL flush", history: Object.fromEntries(history), demo: true };
  };
}

function makeAlert(
  { risk }: CardInput,
  kind: AlertEvent["kind"],
  previousLevel: AlertEvent["previousLevel"],
): AlertEvent {
  return {
    kind,
    previousLevel,
    position: risk.positions[0],
    level: risk.level,
    risk,
    at: risk.at,
    authority: risk.authority,
  };
}

async function replaySamples() {
  const replay = demoRun();
  const start = await replay(0);
  const critical = await replay(115);
  critical.alert = makeAlert(critical, "level_up", "danger");

  // Extend a SOL-only variant of the crash to show its position crossing liquidation.
  const solOnly = demoRun({ ...SOL_FLUSH, legs: SOL_FLUSH.legs.filter(({ symbol }) => symbol === "SOL") });
  const liquidated = await solOnly(115, [{ symbol: "SOL", pct: -0.05 }]);
  liquidated.alert = makeAlert(liquidated, "liquidated", "critical");
  return { start, critical, liquidated };
}

function liveSample(): CardInput {
  const snapshot = normalizeTraderState(
    trader as unknown as RawTraderState,
    lotDecimalsFromMarkets(markets),
    capturedAt,
  );
  const candles = {
    ANT: normalizeCandles(antCandles.bars),
    SOL: normalizeCandles(solCandles.bars),
  };
  const vols = Object.fromEntries(Object.entries(candles).map(([symbol, bars]) => [symbol, realizedVol24h(bars)]));
  const history = Object.fromEntries(Object.entries(candles).map(([symbol, bars]) => [
    symbol,
    bars
      .filter(({ t }) => t >= capturedAt - 49 * HOUR && t + HOUR < capturedAt)
      .map(({ t, c }) => ({ t: t + HOUR, price: c })),
  ]));
  const risk = assessRisk({ snapshot, vols, funding: normalizeFunding(funding.events), now: capturedAt });
  return { risk, history, demo: false };
}

const { start, critical, liquidated } = await replaySamples();
const samples = {
  "demo-critical": critical,
  "demo-start": start,
  "live-fixture": liveSample(),
  liquidated,
};
await mkdir(output, { recursive: true });
for (const [name, sample] of Object.entries(samples)) {
  const started = performance.now();
  const image = await renderer.riskCard(sample);
  const elapsed = performance.now() - started;
  await writeFile(new URL(`${name}.png`, output), image);
  console.log(`docs/cards/${name}.png · ${sample.risk.level} · ${elapsed.toFixed(0)} ms`);
}
