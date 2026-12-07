import type { Watch, WatchStore } from "../core/ports.js";

const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/u;

export type WalletSelection = Pick<Watch, "authority" | "label"> & { watched: boolean };

export class WalletSelectionError extends Error {}

export function isWalletAddress(address: string): boolean {
  return BASE58_ADDRESS.test(address);
}

export function shortAuthority(authority: string): string {
  if (authority.startsWith("demo:")) return "Demo account";
  if (authority.length <= 9) return authority;
  return `${authority.slice(0, 4)}…${authority.slice(-4)}`;
}

export function findWatch(watches: Watch[], selector: string): Watch | undefined {
  const exact = watches.find((watch) => watch.authority === selector);
  if (exact) return exact;

  const label = selector.toLowerCase();
  const shortAddress = selector.replace("...", "…");
  const matches = watches.filter((watch) =>
    watch.label?.toLowerCase() === label || shortAuthority(watch.authority) === shortAddress,
  );
  if (matches.length > 1) {
    throw new WalletSelectionError("Several watches match. Use the full wallet address.");
  }
  return matches[0];
}

export function selectWallet(watches: Watch[], selector?: string): WalletSelection {
  const watch = selector ? findWatch(watches, selector) : watches[0];
  if (watch) return { authority: watch.authority, label: watch.label, watched: true };
  if (selector && isWalletAddress(selector)) return { authority: selector, watched: false };
  throw new WalletSelectionError(selector
    ? "I couldn't find that wallet. Use /wallets to see your watches."
    : "You're not watching any wallets yet. Use /watch <address> or try /demo.");
}

export type WalletContext = { chatId: number; watches: WatchStore };

export async function resolveWallet(ctx: WalletContext, selector?: string): Promise<WalletSelection> {
  return selectWallet(await ctx.watches.listByChat(ctx.chatId), selector);
}
