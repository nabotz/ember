import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { JsonKvStore } from "./json-kv-store.js";

interface Settings {
  threshold: number;
  llmKeySealed?: string;
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "liqpilot-kv-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("JsonKvStore", () => {
  it("returns undefined for a missing file and missing key", async () => {
    const store = new JsonKvStore<Settings>(join(dir, "kv.json"));
    await expect(store.get("chat:1")).resolves.toBeUndefined();
    await expect(store.keys()).resolves.toEqual([]);
  });

  it("sets and gets a value", async () => {
    const store = new JsonKvStore<Settings>(join(dir, "kv.json"));
    await store.set("chat:1", { threshold: 0.25 });

    await expect(store.get("chat:1")).resolves.toEqual({ threshold: 0.25 });
    await expect(store.get("chat:2")).resolves.toBeUndefined();
  });

  it("isolates the stored value from later caller mutation", async () => {
    const store = new JsonKvStore<Settings>(join(dir, "kv.json"));
    const value: Settings = { threshold: 0.5 };
    await store.set("chat:1", value);

    value.threshold = 0.9;

    await expect(store.get("chat:1")).resolves.toEqual({ threshold: 0.5 });
  });

  it("overwrites an existing key", async () => {
    const store = new JsonKvStore<Settings>(join(dir, "kv.json"));
    await store.set("chat:1", { threshold: 0.1 });
    await store.set("chat:1", { threshold: 0.2 });

    await expect(store.get("chat:1")).resolves.toEqual({ threshold: 0.2 });
    await expect(store.keys()).resolves.toEqual(["chat:1"]);
  });

  it("deletes a key and reports whether it existed", async () => {
    const store = new JsonKvStore<Settings>(join(dir, "kv.json"));
    await store.set("chat:1", { threshold: 0.1 });

    await expect(store.delete("chat:1")).resolves.toBe(true);
    await expect(store.get("chat:1")).resolves.toBeUndefined();
    await expect(store.delete("chat:1")).resolves.toBe(false);
  });

  it("persists across two instances", async () => {
    const file = join(dir, "kv.json");
    const first = new JsonKvStore<Settings>(file);
    await first.set("chat:1", { threshold: 0.3, llmKeySealed: "v1.a.b.c" });
    await first.set("chat:2", { threshold: 0.7 });

    const second = new JsonKvStore<Settings>(file);
    await expect(second.get("chat:1")).resolves.toEqual({ threshold: 0.3, llmKeySealed: "v1.a.b.c" });
    await expect(second.get("chat:2")).resolves.toEqual({ threshold: 0.7 });

    await second.delete("chat:2");
    await expect(new JsonKvStore<Settings>(file).keys()).resolves.toEqual(["chat:1"]);
  });

  it("writes a valid file after 20 concurrent sets", async () => {
    const file = join(dir, "kv.json");
    const store = new JsonKvStore<Settings>(file);
    await Promise.all(Array.from({ length: 20 }, (_, i) => store.set(`chat:${i}`, { threshold: i / 100 })));

    const parsed = JSON.parse(await readFile(file, "utf8")) as { version: number; entries: Record<string, Settings> };
    expect(parsed.version).toBe(1);
    expect(Object.keys(parsed.entries)).toHaveLength(20);
    await expect(new JsonKvStore<Settings>(file).keys()).resolves.toHaveLength(20);
  });
});