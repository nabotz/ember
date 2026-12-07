// Composition root: wires data sources, risk, storage, Q&A, bot and alerts.
import "dotenv/config";
import { join } from "node:path";
import { startAlertLoop } from "./alerts/loop.js";
import { createBot } from "./bot/index.js";
import { createLiveSource } from "./data/phoenix-source.js";
import { createReplay } from "./data/replay-source.js";
import { createKeywordQa } from "./qa/index.js";
import { createRiskService, createRoutingRiskService } from "./risk/service.js";
import { JsonWatchStore } from "./store/json-watch-store.js";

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
const qa = createKeywordQa({ risk, watches });
const { bot, alertSink } = createBot({ token, risk, watches, demo: replay.demo, qa });

const alerts = startAlertLoop({
  watches,
  risk,
  sink: alertSink,
  isDemo: replay.demo.isDemo,
  intervalMs: pollMs,
  demoIntervalMs: 5_000,
});

const shutdown = () => {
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
  { command: "list", description: "Wallets you watch" },
  { command: "liqs", description: "Past liquidations" },
  { command: "help", description: "How to use liqpilot" },
]);
await bot.start({
  drop_pending_updates: true,
  onStart: (me) => console.log(`liqpilot running as @${me.username}; polling every ${pollMs}ms`),
});
