// Composition root: wires data sources, risk, storage, Q&A, bot and alerts.
import "dotenv/config";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { startAlertLoop } from "./alerts/loop.js";
import { createBot } from "./bot/index.js";
import { createLiveSource } from "./data/phoenix-source.js";
import { createReplay } from "./data/replay-source.js";
import { discoverAuthorities } from "./discover/discover.js";
import { createKeywordQa } from "./qa/index.js";
import { createRadar } from "./radar/radar.js";
import { createCardRenderer } from "./render/card.js";
import { createLlmAnswerer, type LlmConfig } from "./qa/llm/index.js";
import { createRiskService, createRoutingRiskService } from "./risk/service.js";
import { JsonKvStore } from "./store/json-kv-store.js";
import { JsonWatchStore } from "./store/json-watch-store.js";
import { loadSecretKey } from "./store/secret-box.js";

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  console.error("TELEGRAM_BOT_TOKEN is not set. Copy .env.example to .env and fill it in.");
  process.exit(1);
}
const dataDir = process.env.DATA_DIR ?? "./data";
const pollMs = Number(process.env.POLL_INTERVAL_MS ?? 15_000);

const replay = createReplay();
const risk = createRoutingRiskService({
  live: createRiskService(createLiveSource({ apiUrl: process.env.PHOENIX_API_URL })),
  demo: createRiskService(replay.source),
  isDemo: replay.demo.isDemo,
});
const watches = new JsonWatchStore(join(dataDir, "watches.json"));

// Liquidation radar: real Phoenix wallets, ranked by distance to liquidation.
// Discovery accumulates wallets in the background; the seed makes a fresh deploy non-empty.
const radarSeed: string[] = JSON.parse(await readFile(new URL("../fixtures/radar-seed.json", import.meta.url), "utf8"));
const radarPdaCache = new JsonKvStore<string>(join(dataDir, "radar-pda-authority-cache.json"));
const radar = createRadar({
  risk,
  walletsStore: new JsonKvStore<{ firstSeen: number; lastSeen: number }>(join(dataDir, "radar-wallets.json")),
  seed: radarSeed,
  discover: () =>
    discoverAuthorities({
      apiUrl: process.env.PHOENIX_API_URL ?? "https://perp-api.phoenix.trade",
      rpcUrl: process.env.SOLANA_RPC_URL?.trim() || "https://api.mainnet-beta.solana.com",
      symbols: ["SOL", "BTC", "ETH", "ANT", "HYPE"],
      fillsPerMarket: 30,
      cache: radarPdaCache,
    }),
  log: (message) => console.warn(`[ember] ${message}`),
});
radar.start();
// BYOK LLM is optional: without EMBER_SECRET the keyword router answers everything.
const llmSecret = process.env.EMBER_SECRET;
const llm = llmSecret?.trim()
  ? { store: new JsonKvStore<LlmConfig>(join(dataDir, "llm.json")), secretKey: loadSecretKey(llmSecret) }
  : undefined;
if (!llm) console.warn("EMBER_SECRET is not set: /setllm is disabled, keyword Q&A only.");
const qa = createKeywordQa({
  risk,
  watches,
  answerer: llm ? createLlmAnswerer({ ...llm, risk, watches }) : undefined,
});
const { bot, alertSink } = createBot({ token, risk, watches, demo: replay.demo, qa, llm, radar, cards: createCardRenderer() });

const alerts = startAlertLoop({
  watches,
  risk,
  sink: alertSink,
  isDemo: replay.demo.isDemo,
  intervalMs: pollMs,
  demoIntervalMs: 5_000,
});

const shutdown = () => {
  radar.stop();
  alerts.stop();
  void bot.stop();
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

await bot.api.setMyCommands([
  { command: "status", description: "Risk card for your watched wallet" },
  { command: "watch", description: "Watch a Phoenix wallet: /watch <address> [label]" },
  { command: "funding", description: "Funding paid/received, 24h and 7d" },
  { command: "whatif", description: "Simulate a move: /whatif SOL -10" },
  { command: "demo", description: "Play a 3-minute liquidation scenario" },
  { command: "radar", description: "Phoenix wallets closest to liquidation now" },
  { command: "list", description: "Wallets you watch" },
  { command: "liqs", description: "Past liquidations" },
  { command: "setllm", description: "Use your own LLM key (private chat)" },
  { command: "llm", description: "Show your LLM settings" },
  { command: "help", description: "How to use ember" },
]);
await bot.start({
  drop_pending_updates: true,
  onStart: (me) => console.log(`ember running as @${me.username}; polling every ${pollMs}ms`),
});
