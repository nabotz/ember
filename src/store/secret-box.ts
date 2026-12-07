// AES-256-GCM sealing for secrets at rest (e.g. a user-supplied BYOK LLM key).
//
// Sealed format: `v1.<iv b64url>.<tag b64url>.<ciphertext b64url>`
// A fresh random 12-byte IV is used per encryption, and the GCM tag makes
// tampering or a wrong key detectable on decrypt.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";
const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/_-]{43}=?$/;

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error(`secret key must be ${KEY_BYTES} bytes, got ${key?.length ?? 0}`);
  }
}

/** Encrypts `plaintext` into the `v1.<iv>.<tag>.<ciphertext>` sealed format. */
export function encryptSecret(plaintext: string, key: Buffer): string {
  assertKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64url"), tag.toString("base64url"), ciphertext.toString("base64url")].join(".");
}

/** Decrypts a sealed value produced by {@link encryptSecret}. Throws on tampering or a wrong key. */
export function decryptSecret(box: string, key: Buffer): string {
  assertKey(key);
  const parts = box.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("invalid sealed secret: expected v1.<iv>.<tag>.<ciphertext>");
  }
  const [, ivPart, tagPart, dataPart] = parts as [string, string, string, string];
  const iv = decodeBase64Url(ivPart);
  const tag = decodeBase64Url(tagPart);
  const ciphertext = decodeBase64Url(dataPart);
  if (iv.length !== IV_BYTES) throw new Error("invalid sealed secret: bad iv length");
  if (tag.length !== TAG_BYTES) throw new Error("invalid sealed secret: bad auth tag length");

  const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    // GCM failures are indistinguishable by design; report one clear message.
    throw new Error("cannot decrypt secret: wrong key or tampered ciphertext");
  }
}

function decodeBase64Url(value: string): Buffer {
  // An empty segment is legal for the ciphertext of an empty plaintext.
  if (!/^[A-Za-z0-9_-]*$/.test(value)) {
    throw new Error("invalid sealed secret: expected base64url segments");
  }
  return Buffer.from(value, "base64url");
}

/**
 * Reads the master key from an env value: either 64 hex characters or base64
 * that decodes to 32 bytes. Throws a clear message when it is missing or wrong.
 */
export function loadSecretKey(envValue: string | undefined): Buffer {
  const raw = envValue?.trim();
  if (!raw) {
    throw new Error(
      "LIQPILOT_SECRET is not set; generate one with: node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\"",
    );
  }

  if (HEX_PATTERN.test(raw)) {
    const key = Buffer.from(raw, "hex");
    if (key.length === KEY_BYTES) return key;
  }

  if (BASE64_PATTERN.test(raw)) {
    const key = Buffer.from(raw, "base64");
    if (key.length === KEY_BYTES) return key;
  }

  throw new Error(
    `LIQPILOT_SECRET must be 64 hex characters or base64 encoding exactly ${KEY_BYTES} bytes; got ${raw.length} characters`,
  );
}