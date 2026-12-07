// Phoenix fills carry no wallet, but the on-chain transaction does: when the
// Eternal program adds a position it logs a marker line and then the trader
// PDA on the following line. Pure log parsing, no I/O.
//
// Verified against the live program (2026-12-07), example tx
// 2NGSw8CVPEWyRPvuCj85GGLwk3SBVonimvwyCFENtnmq8zMBAWqCkPwvcBVBbFnBgZYNQADLQkGbo5mWhjYKVVMh
// -> trader PDA 9NosFAGSqcKKdVnS4qgEmRYpokYmnX8HEPy1tSbcGQHN.

/** Emitted immediately before the trader PDA line. */
export const TRADER_MARKER = "Attempting to add position to trader";

/** `Program log: ` preamble that Solana puts in front of every program log. */
const LOG_PREFIX = "Program log: ";

const BASE58_BODY = "[1-9A-HJ-NP-Za-km-z]";
/** 32-44 base58 chars: the range a 32-byte Solana pubkey encodes to. */
const BASE58_PUBKEY = new RegExp(`^${BASE58_BODY}{32,44}$`);
/** Accepts the raw key as well as the full `Program log: <key>` line. */
const MARKER_LINE = new RegExp(`(?:^|${LOG_PREFIX})${TRADER_MARKER}$`);
const PDA_LINE = new RegExp(`(?:^|${LOG_PREFIX})(${BASE58_BODY}{32,44})$`);

/** True for a base58 string of the length a 32-byte pubkey encodes to. */
export function isBase58Pubkey(value: string): boolean {
  return BASE58_PUBKEY.test(value);
}

function text(line: string): string {
  return line.trim();
}

/**
 * Trader PDAs from a transaction's `meta.logMessages`, in log order.
 * Every marker is honoured, so a transaction with several fills or several
 * traders yields several PDAs (x402-style batched fills are common).
 * Duplicates are removed; a marker with no valid PDA after it is ignored.
 */
export function traderPdasFromLogs(logs: readonly string[]): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < logs.length - 1; i++) {
    const line = logs[i];
    if (line === undefined || !MARKER_LINE.test(text(line))) continue;
    const next = logs[i + 1];
    if (next === undefined) continue;
    const match = PDA_LINE.exec(text(next));
    if (!match) continue;
    const pda = match[1]!;
    if (seen.has(pda)) continue;
    seen.add(pda);
    found.push(pda);
  }
  return found;
}