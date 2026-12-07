// Telegram error messages include the full API URL, which contains the bot
// token. Redact it from everything this process prints, whoever prints it.
const TOKEN = /bot\d{6,}:[A-Za-z0-9_-]{30,}/g;

export function redact(value: unknown): unknown {
  if (typeof value === "string") return value.replace(TOKEN, "bot<redacted>");
  if (value instanceof Error) {
    const copy = new Error(redact(value.message) as string);
    copy.name = value.name;
    copy.stack = value.stack ? (redact(value.stack) as string) : undefined;
    return copy;
  }
  return value;
}

export function installLogRedaction(): void {
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => original(...args.map(redact));
  }
}
