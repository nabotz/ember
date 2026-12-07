import { describe, expect, it } from "vitest";
import { redact } from "./log-redact.js";

describe("redact", () => {
  const url = "request to https://api.telegram.org/bot1234567890:AAHNsnubzZT_nHW8o_NjX8okB-_gIG0IB7U/setMyCommands failed";
  it("removes bot tokens from strings and errors", () => {
    expect(redact(url)).toBe("request to https://api.telegram.org/bot<redacted>/setMyCommands failed");
    const e = redact(new Error(url)) as Error;
    expect(e.message).not.toContain("AAHN");
    expect(e.stack ?? "").not.toContain("AAHN");
  });
  it("leaves other values alone", () => {
    expect(redact(42)).toBe(42);
    expect(redact("botany 123:abc")).toBe("botany 123:abc");
  });
});
