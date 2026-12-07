import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
import { tools } from "../qa/tools.js";

it("serves the shared registry over stdio and requires an address for replay or live lookups", async () => {
  const client = new Client({ name: "liqpilot-test", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      fileURLToPath(new URL("../../node_modules/tsx/dist/cli.mjs", import.meta.url)),
      fileURLToPath(new URL("./server.ts", import.meta.url)),
    ],
    cwd: tmpdir(),
  });
  try {
    await client.connect(transport);
    const list = await client.listTools();
    expect(list.tools.map(({ name }) => name)).toEqual(Object.keys(tools));
    for (const tool of list.tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      if (tool.name !== "list_watched_wallets") expect(tool.inputSchema.required).toContain("wallet");
    }
    await expect(client.callTool({ name: "get_account_risk" })).resolves.toMatchObject({ isError: true });
    await expect(client.callTool({ name: "get_account_risk", arguments: { wallet: "../invalid" } }))
      .resolves.toMatchObject({ isError: true });
    await expect(client.callTool({ name: "list_watched_wallets" })).resolves.toMatchObject({
      content: [{ type: "text", text: "[]" }],
    });
    await expect(client.callTool({ name: "get_account_risk", arguments: { wallet: "demo:1" } }))
      .resolves.toMatchObject({ content: [{ type: "text", text: expect.stringContaining('"authority":"demo:1"') }] });
  } finally {
    await client.close();
  }
});
