import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { config } from "dotenv";
import { createLiveSource } from "../data/phoenix-source.js";
import { createReplay } from "../data/replay-source.js";
import { createRiskService, createRoutingRiskService } from "../risk/service.js";
import { createMcpServer } from "./registry-server.js";

config({ path: fileURLToPath(new URL("../../.env", import.meta.url)), quiet: true });
const replay = createReplay();
const risk = createRoutingRiskService({
  live: createRiskService(createLiveSource({ apiUrl: process.env.PHOENIX_API_URL })),
  demo: createRiskService(replay.source),
  isDemo: replay.demo.isDemo,
});

await createMcpServer(risk).connect(new StdioServerTransport());
