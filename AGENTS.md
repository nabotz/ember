# AGENTS.md: rules for every agent working in this repo

## What we are building
**liqpilot**: a read-only liquidation & funding copilot for **Phoenix perps** traders on Solana, delivered as a Telegram bot.
Hackathon project (Solana "Perps and Prediction Markets"). Hard deadline: **2026-12-09 04:00 WIB**. Working demo > breadth.

- Watch any wallet (no wallet connect, no signing, ever).
- Alert when a position moves toward liquidation (tiered, no spam).
- Funding cost summaries (24h / 7d, projected burn vs margin buffer).
- What-if price shocks ("what if SOL drops 10%?").
- Q&A: keyword router always works; an LLM is optional and **BYOK**: the user brings their own API key.
- `/demo` replays a recorded scenario so judges without Phoenix positions see everything.
- All user-facing text is **English**.

## Stack
TypeScript (strict, ESM, `NodeNext`), Node >= 22, `tsx` to run, `vitest` to test, `grammy` for Telegram, `zod` for validation.
Phoenix SDK: **`@ellipsis-labs/rise`**. **Never use `@jup-ag/phoenix-sdk`** (it is the old spot SDK).

## Layout and ownership
| Path | Owner | Notes |
|---|---|---|
| `src/core/` | Claude | Contracts (`types.ts`, `ports.ts`). **Do not change without asking the coordinator.** |
| `src/data/` | Claude | Live Phoenix source, replay source, raw → domain normalization |
| `src/risk/` | Claude | Risk engine, volatility, funding summary, what-if |
| `src/alerts/` | Claude | Alert level state machine + polling loop |
| `src/bot/` | Codex | grammY bot: commands, inline keyboards, message formatting |
| `src/qa/` | Codex | Keyword intent router, tool registry, BYOK LLM adapter |
| `src/mcp/` | Codex | MCP server exposing the same tool registry (stretch) |
| `src/store/` | DeepSeek | JSON-file stores (watches, settings) |
| `scripts/`, `deploy/` | DeepSeek | Fixture recorder, VPS deploy (pm2/systemd) |
| `fixtures/` | anyone (append only) | Raw API captures. Never hand-edit files in `fixtures/live/`. |

Only edit files your task allows. If you need a contract change, ask; do not work around it.

## Data facts (verified against the live API, 2026-12-07)
- Base URL `https://perp-api.phoenix.trade`. All read endpoints are public (no auth).
- Trader state: `GET /v1/trader/state/{authority}`. Margin numbers are `{ value, decimals, ui }`; use `ui` (decimal string) → `Number`.
- Subaccounts may omit `positions` when empty. Treat missing arrays as `[]`.
- Per-position `liquidationPrice` comes from Phoenix (`margin.positions[symbol].liquidationPrice`). Use it; don't recompute it.
- Hourly funding: `GET /v1/users/{authority}/funding-hourly`. `fundingPayment > 0` = received, `< 0` = paid. `fundingRatePercentage` is percent **per hour**; positive means longs pay shorts.
- Timestamps from the API are unix **seconds**; domain types use unix **ms**.
- Maintenance margin = initial margin × 50% (`riskFactors.maintenanceBps = 5000`); initial margin = notional / maxLeverage of the tier.

## Conventions
- Pure functions for logic; I/O only in `src/data/`, `src/store/`, `src/bot/`, `src/mcp/`.
- No number formatting outside `src/bot/` (and `src/qa/` replies). The risk engine returns raw numbers.
- The LLM never computes numbers: every figure it says comes from a tool result.
- Secrets only via env vars (`.env`, never committed). User-supplied LLM keys are encrypted at rest.
- Tests live next to code as `*.test.ts` and read fixtures from `fixtures/`.

## Commands
```
npm test            # vitest run
npm run typecheck   # tsc --noEmit
npm start           # run the bot
```
A task is done only when `npm run typecheck` and `npm test` pass.

## Commits
Small commits, imperative subject, on your own branch. Say in the body what was built and how it was verified.
