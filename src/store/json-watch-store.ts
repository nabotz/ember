// WatchStore backed by a single JSON file. See src/core/ports.ts for the contract.
//
// File shape: { "version": 1, "watches": Watch[] }
import type { Watch, WatchStore } from "../core/ports.js";
import { AtomicJsonFile } from "./atomic-file.js";

const FILE_VERSION = 1;

interface WatchFile {
  version: number;
  watches: Watch[];
}

/**
 * JSON-file implementation of {@link WatchStore}.
 *
 * The file is loaded lazily on first use; a missing file means "no watches yet".
 * An in-memory copy is kept as the source of truth and every mutation is
 * written back atomically.
 */
export class JsonWatchStore implements WatchStore {
  readonly #file: AtomicJsonFile;
  #watches: Watch[] | undefined;
  #loading: Promise<void> | undefined;

  constructor(filePath: string) {
    this.#file = new AtomicJsonFile(filePath);
  }

  /** Path of the backing file (handy for logs and tests). */
  get filePath(): string {
    return this.#file.path;
  }

  async list(): Promise<Watch[]> {
    await this.#load();
    return this.#current().map(cloneWatch);
  }

  async listByChat(chatId: number): Promise<Watch[]> {
    await this.#load();
    return this.#current()
      .filter((watch) => watch.chatId === chatId)
      .map(cloneWatch);
  }

  /** Adds a watch, replacing any existing (chatId, authority) pair. */
  async add(watch: Watch): Promise<void> {
    await this.#load();
    // Mutate synchronously after the await so concurrent adds cannot lose writes.
    const next = this.#current().filter((existing) => !isSameWatch(existing, watch));
    next.push(cloneWatch(watch));
    this.#watches = next;
    await this.#file.write(toFile(next));
  }

  /** Removes a watch; returns true when one was actually removed. */
  async remove(chatId: number, authority: string): Promise<boolean> {
    await this.#load();
    const watches = this.#current();
    const next = watches.filter((watch) => !(watch.chatId === chatId && watch.authority === authority));
    if (next.length === watches.length) return false;
    this.#watches = next;
    await this.#file.write(toFile(next));
    return true;
  }

  #current(): Watch[] {
    return this.#watches ?? [];
  }

  async #load(): Promise<void> {
    if (this.#watches) return;
    this.#loading ??= (async () => {
      const parsed = await this.#file.read<unknown>();
      this.#watches = parseWatchFile(parsed);
    })();
    try {
      await this.#loading;
    } finally {
      // Allow a retry after a failed load instead of caching the rejection forever.
      this.#loading = undefined;
    }
  }
}

function isSameWatch(a: Watch, b: Watch): boolean {
  return a.chatId === b.chatId && a.authority === b.authority;
}

function toFile(watches: Watch[]): WatchFile {
  return { version: FILE_VERSION, watches: watches.map(cloneWatch) };
}

function cloneWatch(watch: Watch): Watch {
  const copy: Watch = {
    chatId: watch.chatId,
    authority: watch.authority,
    demo: watch.demo,
    createdAt: watch.createdAt,
  };
  if (watch.label !== undefined) copy.label = watch.label;
  return copy;
}

/** Tolerates older/looser files: bad entries are dropped, a bad shape means "empty". */
function parseWatchFile(raw: unknown): Watch[] {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : (raw as { watches?: unknown }).watches;
  if (!Array.isArray(list)) return [];
  const watches: Watch[] = [];
  for (const entry of list) {
    const watch = parseWatch(entry);
    if (watch) watches.push(watch);
  }
  return watches;
}

function parseWatch(raw: unknown): Watch | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const value = raw as Record<string, unknown>;
  const chatId = value["chatId"];
  const authority = value["authority"];
  const demo = value["demo"];
  const createdAt = value["createdAt"];
  const label = value["label"];
  if (typeof chatId !== "number" || !Number.isFinite(chatId)) return undefined;
  if (typeof authority !== "string" || authority === "") return undefined;
  const watch: Watch = {
    chatId,
    authority,
    demo: typeof demo === "boolean" ? demo : false,
    createdAt: typeof createdAt === "number" && Number.isFinite(createdAt) ? createdAt : 0,
  };
  if (typeof label === "string" && label !== "") watch.label = label;
  return watch;
}