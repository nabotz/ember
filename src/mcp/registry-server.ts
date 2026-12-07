import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { RiskService } from "../core/ports.js";
import { findTool, publicWalletInput, toolInputSchema, tools } from "../qa/tools.js";
import { ZodError } from "zod";

const definitions = Object.values(tools).map(({ name, description, input }) => {
  const hasWallet = "wallet" in input.shape;
  return {
    name,
    description: hasWallet ? description : "Returns an empty list because MCP has no Telegram watch list.",
    inputSchema: toolInputSchema(hasWallet ? input.extend({ wallet: publicWalletInput }) : input),
    annotations: { readOnlyHint: true },
  };
});

export function createMcpServer(risk: RiskService): Server {
  const server = new Server({ name: "liqpilot", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: definitions }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    function toolError(text: string) {
      return { content: [{ type: "text" as const, text }], isError: true };
    }

    const tool = findTool(params.name);
    if (!tool) return toolError("Unknown liqpilot tool.");
    try {
      const result = await tool.run({ risk }, params.arguments ?? {});
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    } catch (error) {
      return toolError(error instanceof ZodError
        ? "Invalid arguments. Check the tool schema and pass a Solana wallet or demo:1 for wallet lookups."
        : "The Phoenix lookup failed. Please try again.");
    }
  });
  return server;
}
