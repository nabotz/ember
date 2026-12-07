import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret, loadSecretKey } from "./secret-box.js";

const key = randomBytes(32);
const otherKey = randomBytes(32);

describe("secret box", () => {
  it("round trips a plaintext", () => {
    const sealed = encryptSecret("sk-ant-api03-secret", key);
    expect(decryptSecret(sealed, key)).toBe("sk-ant-api03-secret");
  });

  it("round trips unicode and empty strings", () => {
    expect(decryptSecret(encryptSecret("", key), key)).toBe("");
    expect(decryptSecret(encryptSecret("clé 🔐 sëcret", key), key)).toBe("clé 🔐 sëcret");
  });

  it("uses the documented v1.<iv>.<tag>.<ciphertext> format with a 12-byte iv", () => {
    const sealed = encryptSecret("hi", key);
    const parts = sealed.split(".");
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe("v1");
    expect(Buffer.from(parts[1] as string, "base64url")).toHaveLength(12);
    expect(Buffer.from(parts[2] as string, "base64url")).toHaveLength(16);
    expect(parts[1]).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("never reuses an iv", () => {
    const a = encryptSecret("same", key).split(".")[1];
    const b = encryptSecret("same", key).split(".")[1];
    expect(a).not.toBe(b);
  });

  it("throws on a wrong key", () => {
    const sealed = encryptSecret("sk-secret", key);
    expect(() => decryptSecret(sealed, otherKey)).toThrow(/wrong key or tampered/i);
  });

  it("throws on tampered ciphertext", () => {
    const [version, iv, tag, data] = encryptSecret("sk-secret", key).split(".") as [string, string, string, string];
    const bytes = Buffer.from(data, "base64url");
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    const tampered = [version, iv, tag, bytes.toString("base64url")].join(".");
    expect(() => decryptSecret(tampered, key)).toThrow(/wrong key or tampered/i);
  });

  it("throws on a tampered auth tag", () => {
    const [version, iv, tag, data] = encryptSecret("sk-secret", key).split(".") as [string, string, string, string];
    const bytes = Buffer.from(tag, "base64url");
    bytes[0] = (bytes[0] ?? 0) ^ 0xff;
    expect(() => decryptSecret([version, iv, bytes.toString("base64url"), data].join("."), key)).toThrow(
      /wrong key or tampered/i,
    );
  });

  it("throws on a malformed sealed value", () => {
    expect(() => decryptSecret("not-a-sealed-value", key)).toThrow(/invalid sealed secret/i);
    expect(() => decryptSecret("v2.a.b.c", key)).toThrow(/invalid sealed secret/i);
  });

  it("rejects a key of the wrong length", () => {
    expect(() => encryptSecret("x", randomBytes(16))).toThrow(/32 bytes/);
  });
});

describe("loadSecretKey", () => {
  it("accepts 64 hex characters", () => {
    const hex = randomBytes(32).toString("hex");
    const loaded = loadSecretKey(hex);
    expect(loaded).toHaveLength(32);
    expect(loaded.toString("hex")).toBe(hex);
  });

  it("accepts base64 of 32 bytes", () => {
    const raw = randomBytes(32);
    expect(loadSecretKey(raw.toString("base64")).toString("hex")).toBe(raw.toString("hex"));
    expect(loadSecretKey(raw.toString("base64url")).toString("hex")).toBe(raw.toString("hex"));
    expect(loadSecretKey(`  ${raw.toString("base64")}  `).toString("hex")).toBe(raw.toString("hex"));
  });

  it("throws a clear error when the value is missing", () => {
    expect(() => loadSecretKey(undefined)).toThrow(/LIQPILOT_SECRET is not set/);
    expect(() => loadSecretKey("")).toThrow(/LIQPILOT_SECRET is not set/);
    expect(() => loadSecretKey("   ")).toThrow(/LIQPILOT_SECRET is not set/);
  });

  it("throws on a bad value", () => {
    expect(() => loadSecretKey("too-short")).toThrow(/must be 64 hex characters/);
    expect(() => loadSecretKey("z".repeat(64))).toThrow(/must be 64 hex characters/);
    // Valid base64 but only 16 bytes.
    expect(() => loadSecretKey(randomBytes(16).toString("base64"))).toThrow(/must be 64 hex characters/);
  });

  it("produces a key usable for sealing", () => {
    const loaded = loadSecretKey(randomBytes(32).toString("hex"));
    expect(decryptSecret(encryptSecret("round-trip", loaded), loaded)).toBe("round-trip");
  });
});