// Composition root: wires data sources, risk, storage, Q&A, bot and alerts.
import "dotenv/config";
import { installLogRedaction } from "./log-redact.js";
installLogRedaction();
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { startDigest, type DigestScheduler } from "./alerts/digest.js";
import { startAlertLoop } from "./alerts/loop.js";
import { BOT_COMMANDS } from "./bot/commands.js";
import { createBot } from "./bot/index.js";
import { createMarketService } from "./data/markets.js";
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
import { JsonSettingsStore } from "./store/settings-store.js";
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
const settings = new JsonSettingsStore(join(dataDir, "settings.json"));
const markets = createMarketService({ apiUrl: process.env.PHOENIX_API_URL });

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
// The bot needs the digest's preview and the digest needs the bot's sink; the closure breaks the cycle.
let digestScheduler: DigestScheduler | undefined;
const { bot, alertSink, digestSink } = createBot({
  token,
  risk,
  watches,
  demo: replay.demo,
  qa,
  llm,
  radar,
  cards: createCardRenderer(),
  settings,
  markets,
  digest: {
    preview: (chatId) => {
      if (!digestScheduler) throw new Error("digest not started");
      return digestScheduler.preview(chatId);
    },
  },
});
digestScheduler = startDigest({ watches, risk, settings, sink: digestSink });

const alerts = startAlertLoop({
  watches,
  risk,
  sink: alertSink,
  isDemo: replay.demo.isDemo,
  intervalMs: pollMs,
  demoIntervalMs: 5_000,
  isMuted: async (chatId) => (await settings.get(chatId)).mutedUntil > Date.now(),
});

const shutdown = () => {
  digestScheduler?.stop();
  radar.stop();
  alerts.stop();
  void bot.stop();
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The command menu is cosmetic: never let a network blip at startup kill the bot.
void (async () => {
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      await bot.api.setMyCommands(BOT_COMMANDS);
      return;
    } catch (err) {
      console.warn(`setMyCommands failed (attempt ${attempt}/5): ${(err as Error).message}`);
      await sleep(5_000 * attempt);
    }
  }
})();

// Long polling: retry startup on network errors instead of exiting.
for (let attempt = 1; ; attempt++) {
  try {
    await bot.start({
      drop_pending_updates: true,
      onStart: (me) => console.log(`ember running as @${me.username}; polling every ${pollMs}ms`),
    });
    break; // bot.stop() was called
  } catch (err) {
    console.error(`bot.start failed (attempt ${attempt}): ${(err as Error).message}`);
    await sleep(Math.min(60_000, 5_000 * attempt));
  }
}
