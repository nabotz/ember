import type { BotCommand } from "grammy/types";
import { escapeHtml, formatPanel } from "./format.js";

const groups = [
  { title: "Monitor", commands: [
    { command: "positions", args: "[wallet]", description: "View positions and liquidation risk" },
    { command: "radar", description: "Find wallets closest to liquidation" },
    { command: "watch", args: "<address> [label]", description: "Watch a public Solana wallet" },
    { command: "wallets", description: "View or remove watched wallets" },
  ] },
  { title: "Markets", commands: [
    { command: "funding", args: "[SYMBOL]", description: "View wallet funding or a market rate" },
    { command: "rates", description: "Rank markets by funding APR" },
    { command: "whatif", args: "<SYMBOL> <±pct>", description: "Simulate a price move" },
    { command: "stress", args: "[wallet]", description: "Stress test and what it takes to be safe" },
  ] },
  { title: "Settings", commands: [
    { command: "mute", description: "Pause or resume alerts" },
    { command: "settings", description: "Manage alerts, daily digest and AI answers" },
    { command: "demo", description: "Play the recorded liquidation scenario" },
    { command: "help", description: "Show available commands" },
  ] },
] satisfies { title: string; commands: (BotCommand & { args?: string })[] }[];

export const BOT_COMMANDS: BotCommand[] = groups.flatMap(({ commands }) =>
  commands.map(({ command, description }) => ({ command, description })),
);

export function formatHelp(): string {
  const entries = groups.flatMap(({ title, commands }) => [
    `<b>${title}</b>`,
    ...commands.map(({ command, args, description }) =>
      `<code>/${command}${args ? ` ${escapeHtml(args)}` : ""}</code> · ${description}`,
    ),
  ]);
  return formatPanel("Commands", [...entries, "", "Read-only: no wallet connect, no signing."]);
}
