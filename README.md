# Ember 🔥

**Know before you burn.** Read-only liquidation and funding copilot for Phoenix perps traders on Solana, delivered as a Telegram bot.

## The problem

Perp traders get liquidated while they sleep, commute, or stare at a different chart. The exchange UI only helps while it is open, and "8% from liquidation" means very different things on BTC and on a memecoin. Funding is a slow leak that most traders never add up until it has eaten their margin.

## What Ember does

Ember watches a Phoenix perps wallet from the outside, with **no wallet connect, no signing and no API key**, and talks to you in Telegram:

- **How close is liquidation, really?** Each position's distance to Phoenix's own liquidation price, in percent *and* in units of that market's 24h realized volatility (σ). "1.3% away, 0.3σ" says *one ordinary hour can end this*.
- **Tell me before, not after.** A tiered alert ladder (🔵 watch → 🟡 warning → 🟠 danger → 🔴 critical) escalates immediately and stays quiet while nothing changes. It also flags new liquidations in the wallet's history.
- **What is funding costing me?** Net paid/received over 24h and 7d, today's run-rate, and *how many days until funding alone eats your margin buffer*.
- **What if?** `/whatif SOL -15` reprices the account with a margin model that reproduces Phoenix's liquidation price on live data.
- **Liquidation radar.** `/radar` lists real Phoenix wallets closest to liquidation right now, found by reading Solana transaction logs. One tap watches one.
- **Ask in plain words** ("which position is most at risk?", "kalau SOL turun 10%?") with a keyword router that always works, or your own LLM key (BYOK) for free-form questions. The same tools are exposed over **MCP**, so agents like Claude can use them too.

**Who it's for:** Phoenix traders who can't watch the screen 24/7, people following other traders' wallets, and community or desk risk monitors.

## Why Solana, why Phoenix

- **Risk is public on-chain, so a copilot can be read-only.** Phoenix positions, margin and liquidation history live on Solana and are served by a public API. Anyone can monitor any wallet without custody or credentials; on a centralized exchange the same tool would need your API key.
- **Same numbers as the exchange.** Ember reads Phoenix's own liquidation prices and risk tiers through the Rise SDK. Its what-if model is tested against Phoenix's live values: $214.00 modeled vs $214.01 from the API on the fixture wallet.
- **Block-speed markets need fast warnings.** Solana produces a block about every 400 ms, and a perp can go from danger to liquidated within minutes. Ember polls every 15 s and alerts on the first worsening reading.
- **Only possible on an open ledger.** The radar finds active traders by walking Phoenix fills → Solana transaction logs → trader PDA → wallet.
- **Sustainable by design.** The core is free and stateless apart from a JSON store. LLM costs are carried by the user's own key (BYOK), so serving more users costs almost nothing. A natural next step is a one-tap "reduce position" link routed with a Phoenix Flight builder code; it is not built, since Ember is read-only today.

## Try it

<https://t.me/emberperpbot>

Commands to try first:

- `/start` — intro card with buttons to watch a wallet or start the demo
- `/demo` — a scripted ~3-minute liquidation scenario, no wallet needed
- `/radar` — real Phoenix wallets closest to liquidation right now, one tap to watch
- `/watch <address>` — watch any public Solana wallet (read-only, no signing)
- `/status` — risk card for your watched wallet
- `/funding` — funding paid or received over 24h and 7d
- `/whatif SOL -10` — what a 10% SOL drop does to your margin
- Or just ask: "Which position is most at risk?"

## Commands

| Command | What it does |
|---|---|
| `/start` | Intro: what Ember does, with buttons to watch a wallet or start the demo |
| `/help` | Command cheat sheet and example questions |
| `/watch <address> [label]` | Load a Phoenix wallet, save it to your watch list, and show its risk card |
| `/unwatch <address or label>` | Stop watching a wallet |
| `/list` | Show the wallets you watch |
| `/status [wallet]` | Full risk card for one wallet, or a one-line summary per wallet when you watch several |
| `/funding [wallet]` | Net funding for 24h and 7d, projected daily cost, and how long the margin buffer lasts |
| `/whatif <SYMBOL> <±percent>` | Simulate one market move, e.g. `/whatif SOL -10` |
| `/liqs [wallet]` | Past liquidation events for the wallet |
| `/demo` | Play the recorded liquidation scenario |
| `/radar` | Real Phoenix wallets closest to liquidation right now, with one-tap Watch buttons |
| `/setllm <preset> <model> <apiKey>` | Save your own LLM key (private chat only) |
| `/llm` | Show the LLM provider and last four characters of your key |
| `/unsetllm` | Delete your LLM settings |

`[wallet]` accepts an address or a label you gave the watch, and defaults to the only wallet you watch. Telegram's command menu shows a subset of these (`/unwatch`, `/unsetllm` and `/start` are only documented in `/help`).

## How it works

Ember is a read-only process. It never asks for a wallet connection and never signs anything: it reads public Phoenix data for an address you name, then pushes Telegram messages into the chat that registered the watch.

```
Phoenix REST API  (Rise SDK + plain fetch)
        │  raw JSON
        ▼
   src/data  ── normalise to domain types ──►  src/risk  (engine, margin model, funding, vol)
                                                  │
                    ┌─────────────────────────────┴──────────────┐
                    ▼                                            ▼
             src/alerts  (poll loop,                     src/qa  (keyword router,
             level state machine)                         optional BYOK LLM)
                    │                                            │
                    └──────────────►  src/bot  ◄─────────────────┘
                                         │
                                         ▼
                                     Telegram
```

Trader state comes from `GET /v1/trader/state/{authority}` through the Rise SDK; endpoints the SDK does not wrap (markets, candles, funding history, liquidations) use plain `fetch`. Raw shapes never leave `src/data/`.

| Path | What lives there |
|---|---|
| `src/core/` | Domain types and the port interfaces between layers. No I/O. |
| `src/data/` | Live Phoenix REST source, the replay source behind `/demo`, and raw → domain normalization |
| `src/risk/` | Risk engine, linear margin model (what-if and demo), funding summary, realized volatility |
| `src/alerts/` | Alert level state machine and the polling loop |
| `src/bot/` | grammY bot: commands, inline keyboards, message formatting, LLM setup commands |
| `src/qa/` | Keyword intent router, tool registry, optional BYOK LLM answerer |
| `src/mcp/` | stdio MCP server exposing the same tool registry |
| `src/store/` | JSON-file stores (watches, per-chat settings) and the AES-256-GCM secret box |
| `src/discover/` | Trader discovery: fills → transaction logs → trader PDA → wallet authority |
| `src/radar/` | Liquidation radar: accumulates discovered wallets and ranks them by distance to liquidation |

## Accuracy

Ember does not re-invent Phoenix's math. Per-position liquidation prices are Phoenix's own values, straight from the API. The linear margin model in `src/risk/margin-model.ts` is used only where a hypothetical is unavoidable — what-if shocks and the demo — and it is checked against live data: on the captured live API fixture it reproduces Phoenix's own liquidation price to within a tenth of a dollar and derives Phoenix's exact risk tier.

```bash
npm test -- src/risk/margin-model.test.ts
```

That file also asserts that a zero shock changes nothing, that a shock down to the liquidation price pushes the account into a liquidatable-or-worse tier, and that the liquidation price of a position is invariant to shocks of that same position.

### Alert ladder

Distance to liquidation is measured in 24h realized volatility (sigma), computed from hourly candles as `distance / vol24h`. Percent alone is the fallback when volatility is unknown (fewer than 24 usable hourly returns). Closer than 1.5% is always critical, whatever volatility says.

| Level | Distance in sigma | Distance in percent (fallback) |
|---|---|---|
| `critical` | < 0.75σ | < 2% |
| `danger` | 0.75σ – 1.5σ | 2% – 5% |
| `warning` | 1.5σ – 2.5σ | 5% – 10% |
| `watch` | 2.5σ – 4σ | 10% – 20% |
| `ok` | ≥ 4σ | ≥ 20% |

Phoenix's own risk tier can only make a reading worse: `atRisk` floors the level at `warning`, `cancellable` at `danger`, and `liquidatable`, `backstopLiquidatable` and `highRisk` at `critical`. Alert state lives in `src/alerts/machine.ts`: the first reading of a new watch stays quiet, downgrades need confirmations from two polls, a downgrade starts a 10-minute recovery cooldown, and a liquidation event in the wallet's history is always `critical`.

## Bring your own LLM (optional)

Free-text questions work without any API key: a keyword router handles risk, funding, what-if, history and watch-list questions on its own. If you want better free-form answers, you can connect your own model (BYOK — bring your own key). Ember has no built-in key and no shared quota; the provider bill is yours.

Send the command in a private chat with the bot:

```bash
/setllm anthropic claude-haiku-4-5 sk-ant-...
/setllm openai <model> sk-...
/setllm openrouter <provider/model> sk-or-...
/setllm deepseek <model> sk-...
/setllm custom https://api.example.com/v1 <model> <apiKey>
```

How the key is handled:

- The `/setllm` message is deleted from the chat immediately, so the key does not sit in history (if Telegram refuses the delete, the bot tells you to delete it yourself).
- The provider and model are tested with a real call before anything is stored; a rejected key is not saved.
- The key is encrypted with AES-256-GCM using `EMBER_SECRET` before it touches disk, in `DATA_DIR/llm.json`. Losing `EMBER_SECRET` makes stored keys unreadable.
- Setup commands work only in a private chat, and `/llm` shows the provider, the model, and the last four characters of the key — never the key.

The LLM never computes numbers. Every figure it states has to come from a tool result (`src/qa/tools.ts`), which is the same read-only registry the keyword router and the MCP server use. If the LLM call fails, the keyword router answers instead.

## Run it yourself

Prerequisites: Node.js 22 or later, npm, and a bot token from [@BotFather](https://t.me/BotFather).

```bash
git clone <repo-url> ember
cd ember
npm ci
cp .env.example .env
# open .env and set TELEGRAM_BOT_TOKEN (and EMBER_SECRET if you want /setllm)
npm start
```

| Variable | Required | Default | Notes |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | yes | — | BotFather token; the process exits if it is missing |
| `PHOENIX_API_URL` | no | `https://perp-api.phoenix.trade` | Phoenix REST base URL |
| `POLL_INTERVAL_MS` | no | `15000` | How often each watched wallet is re-read |
| `DATA_DIR` | no | `./data` | Directory for the JSON stores, created on demand |
| `EMBER_SECRET` | for `/setllm` | — | 32 bytes as 64 hex chars, the AES-256-GCM key for user LLM keys |
| `SOLANA_RPC_URL` | no | `https://api.mainnet-beta.solana.com` | RPC for radar discovery; a dedicated endpoint (e.g. a free Helius key) finds far more wallets |

Without `EMBER_SECRET` the bot logs a warning, `/setllm` is disabled, and keyword Q&A answers everything.

Checks:

```bash
npm test            # vitest
npm run typecheck   # tsc --noEmit
```

Finding real wallets to watch:

```bash
npm run find-traders
npm run find-traders -- --symbols SOL,BTC --fills 100 --rpc https://your-dedicated-rpc
```

Phoenix fills carry no wallet, so this script walks fills → transaction logs → trader PDA → authority, scores every wallet it finds with the same risk engine the bot uses, prints them closest-to-liquidation first, and writes them to `DATA_DIR/traders.json`. The default RPC is the public mainnet endpoint, which throttles `getTransaction` heavily; set `SOLANA_RPC_URL` (or pass `--rpc`) to a dedicated endpoint for a complete run. The bot reads `SOLANA_RPC_URL` from `.env` for the radar's background discovery; this script does not load `.env`, so export it in the shell or pass `--rpc`.

## Deploy

Ember is a single long-running Node process: no inbound ports, no wallet keys, no database server. `deploy/README.md` covers a one-command VPS setup (`deploy/setup-vps.sh`, which installs Node 22 and pm2 and clones into `/opt/ember`), the secrets to fill in, and updates.

The repo ships a pm2 ecosystem file and `deploy/ember.service` as an alternative systemd supervisor — use one or the other, never both, or Telegram rejects the duplicate long poll. Config comes from `.env` in the repo root and state goes to `DATA_DIR`.

## MCP server

`npm run mcp` starts a local stdio MCP server (no Telegram token, no LLM key) that exposes the same read-only tools as the bot: account risk, funding summary, price shock, liquidation history, and the watch list.

`docs/MCP.md` has the client config for Claude Desktop and Claude Code. Wallet arguments accept a public Solana address or a demo address such as `demo:1`.

## Limitations

- **What-if and the demo move perp marks only.** From the scope comment in `src/risk/margin-model.ts`: spot collateral (SOL, cbBTC) is held at its current value, resting orders are ignored, and the cancel-margin factor is the subaccount's blended one. That is a good approximation for a USDC-margined account and an approximation otherwise.
- **Only trader PDA index 0 is monitored.** Ember asks the Phoenix API for the trader state snapshot without a `traderPdaIndex`, and the Rise SDK defaults that to 0. Every subaccount inside that PDA is read, but a wallet that trades through additional trader PDAs is only partly covered.
- **The demo is not live market data at replay time.** It is a sample cross-margin account driven along a scripted price path, built from real Phoenix data captured earlier: mark prices, leverage tiers, hourly candles and funding rates from `fixtures/live/`. The recorded scenario compresses a 24-hour SOL crash into three minutes: a SOL long starts ~26% from liquidation, SOL slides 23.5% and bounces back, and a small ANT short rides along.
- **Discovery depth depends on the RPC.** `npm run find-traders` skips transactions the RPC refuses to serve; against the public endpoint expect a shallow sample, not the whole market.
- **Volatility can be unknown.** With fewer than 24 usable hourly returns, the ladder falls back to plain percent, and the card shows no sigma figure.
- **Funding projections need a fresh rate.** If a market's newest settled hourly rate is older than 3 hours, the projection skips that market rather than guessing.

## Built during the hackathon

Ember is a new project, built from scratch during the hackathon. The first commit is from December 7, 2026, and the full history is in this repo. Everything in `src/`, `scripts/`, `deploy/` and `fixtures/` was written for this submission:

- Phoenix data layer (Rise SDK + REST), normalization, and a replay source for the demo
- risk engine: liquidation distance in σ, a linear margin model checked against Phoenix's own liquidation price, funding summaries and runway, what-if shocks
- alert state machine (per-position escalation, confirmed recoveries, liquidation detection, anti-flap cooldown)
- Telegram bot, keyword Q&A (English/Indonesian), BYOK LLM adapters, MCP server
- trader discovery from Solana transaction logs and the liquidation radar
- VPS deployment (pm2/systemd)

Open-source components used as dependencies: [`@ellipsis-labs/rise`](https://www.npmjs.com/package/@ellipsis-labs/rise) (Phoenix SDK), [grammY](https://grammy.dev), [zod](https://zod.dev), [`@modelcontextprotocol/sdk`](https://www.npmjs.com/package/@modelcontextprotocol/sdk), dotenv, and vitest/tsx/TypeScript for development.

## License

MIT — see [LICENSE](LICENSE).
