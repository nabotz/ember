# liqpilot MCP

Run `npm ci` in the liqpilot checkout. The stdio server runs locally with Node.js 22 or later and needs no Telegram token, wallet connection, or LLM key.

Add this entry to `claude_desktop_config.json` in Claude Desktop (Settings → Developer → Edit Config), or to `.mcp.json` at the root of your Claude Code project. Replace `/absolute/path/to/liqpilot` in both arguments with the checkout path. On Windows, use forward slashes in paths such as `C:/projects/liqpilot`. Restart Claude Desktop after saving. [Claude Desktop setup](https://modelcontextprotocol.io/docs/develop/connect-local-servers) · [Claude Code setup](https://code.claude.com/docs/en/mcp)

```json
{
  "mcpServers": {
    "liqpilot": {
      "command": "node",
      "args": [
        "/absolute/path/to/liqpilot/node_modules/tsx/dist/cli.mjs",
        "/absolute/path/to/liqpilot/src/mcp/server.ts"
      ]
    }
  }
}
```

You can also start the server from the checkout with `npm run mcp`. Try asking Claude “What is the liquidation risk for `demo:1`?” Wallet lookups require a public Solana address or a demo address. The demo address returns the recorded scenario's final state. The watch-list tool returns an empty list because there is no Telegram chat attached.
