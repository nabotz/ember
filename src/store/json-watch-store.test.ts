import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Watch } from "../core/ports.js";
import { JsonWatchStore } from "./json-watch-store.js";

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "liqpilot-watch-"));
  file = join(dir, "watches.json");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function makeWatch(overrides: Partial<Watch> = {}): Watch {
  return {
    chatId: 111,
    authority: "So1anaAuthor1tyAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    demo: false,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("JsonWatchStore", () => {
  it("starts empty when the file does not exist", async () => {
    const store = new JsonWatchStore(file);
    await expect(store.list()).resolves.toEqual([]);
    await expect(store.listByChat(111)).resolves.toEqual([]);
  });

  it("adds and lists a watch", async () => {
    const store = new JsonWatchStore(file);
    const watch = makeWatch();

    await store.add(watch);

    expect(await store.list()).toEqual([watch]);
    expect(await store.listByChat(watch.chatId)).toEqual([watch]);
    expect(await store.listByChat(999)).toEqual([]);
  });

  it("keeps the optional label", async () => {
    const store = new JsonWatchStore(file);
    const watch = makeWatch({ label: "main wallet" });

    await store.add(watch);

    expect(await store.list()).toEqual([watch]);
  });

  it("filters listByChat per chat", async () => {
    const store = new JsonWatchStore(file);
    await store.add(makeWatch({ chatId: 1, authority: "A" }));
    await store.add(makeWatch({ chatId: 1, authority: "B" }));
    await store.add(makeWatch({ chatId: 2, authority: "A" }));

    const chat1 = await store.listByChat(1);
    expect(chat1.map((w) => w.authority).sort()).toEqual(["A", "B"]);
    expect(await store.listByChat(2)).toHaveLength(1);
    expect(await store.list()).toHaveLength(3);
  });

  it("replaces a duplicate (chatId, authority) watch instead of duplicating it", async () => {
    const store = new JsonWatchStore(file);
    await store.add(makeWatch({ label: "old", createdAt: 1 }));
    await store.add(makeWatch({ label: "new", createdAt: 2 }));

    const watches = await store.list();
    expect(watches).toHaveLength(1);
    expect(watches[0]).toMatchObject({ label: "new", createdAt: 2 });
  });

  it("dedupes relative to the same chat only", async () => {
    const store = new JsonWatchStore(file);
    await store.add(makeWatch({ chatId: 1 }));
    await store.add(makeWatch({ chatId: 2 }));

    expect(await store.list()).toHaveLength(2);
  });

  it("removes a watch and reports whether anything was removed", async () => {
    const store = new JsonWatchStore(file);
    const watch = makeWatch();
    await store.add(watch);

    await expect(store.remove(watch.chatId, watch.authority)).resolves.toBe(true);
    expect(await store.list()).toEqual([]);
    await expect(store.remove(watch.chatId, watch.authority)).resolves.toBe(false);
  });

  it("does not remove a watch of another chat", async () => {
    const store = new JsonWatchStore(file);
    await store.add(makeWatch({ chatId: 1, authority: "A" }));
    await store.add(makeWatch({ chatId: 2, authority: "A" }));

    await expect(store.remove(1, "A")).resolves.toBe(true);
    expect(await store.list()).toEqual([makeWatch({ chatId: 2, authority: "A" })]);
  });

  it("persists across two instances", async () => {
    const first = new JsonWatchStore(file);
    await first.add(makeWatch({ chatId: 7, authority: "persisted", label: "kept" }));

    const second = new JsonWatchStore(file);
    const watches = await second.list();
    expect(watches).toHaveLength(1);
    expect(watches[0]).toMatchObject({ chatId: 7, authority: "persisted", label: "kept" });
    expect(await second.listByChat(7)).toHaveLength(1);
  });

  it("creates the parent directory when missing", async () => {
    const nested = join(dir, "a", "b", "watches.json");
    const store = new JsonWatchStore(nested);
    await store.add(makeWatch());

    const onDisk = JSON.parse(await readFile(nested, "utf8")) as { watches: Watch[] };
    expect(onDisk.watches).toHaveLength(1);
  });

  it("keeps the file valid JSON after 20 concurrent adds", async () => {
    const store = new JsonWatchStore(file);
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => store.add(makeWatch({ chatId: i, authority: `auth-${i}` }))),
    );

    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as { version: number; watches: Watch[] };
    expect(parsed.version).toBe(1);
    expect(parsed.watches).toHaveLength(20);

    const watches = await store.list();
    expect(watches).toHaveLength(20);
    expect(new Set(watches.map((w) => w.authority)).size).toBe(20);

    // A second instance sees the exact same 20 watches.
    expect(await new JsonWatchStore(file).list()).toHaveLength(20);
  });

  it("does not leave a tmp file behind after writing", async () => {
    const store = new JsonWatchStore(file);
    await store.add(makeWatch());

    await expect(readFile(`${file}.tmp`, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});