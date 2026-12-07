// Generic key/value store backed by a single JSON file, used for per-chat
// settings (e.g. an encrypted BYOK LLM key or a preferred alert threshold).
//
// File shape: { "version": 1, "entries": { [key]: T } }
import { AtomicJsonFile } from "./atomic-file.js";

const FILE_VERSION = 1;

interface KvFile<T> {
  version: number;
  entries: Record<string, T>;
}

/**
 * JSON-file key/value store with atomic, serialized writes.
 *
 * The file is loaded lazily on first use; a missing file means "empty". Keys
 * that hold `null` in an older file are treated as absent.
 */
export class JsonKvStore<T> {
  readonly #file: AtomicJsonFile;
  #entries: Record<string, T> | undefined;
  #loading: Promise<void> | undefined;

  constructor(filePath: string) {
    this.#file = new AtomicJsonFile(filePath);
  }

  /** Path of the backing file (handy for logs and tests). */
  get filePath(): string {
    return this.#file.path;
  }

  async get(key: string): Promise<T | undefined> {
    await this.#load();
    const entries = this.#current();
    if (!Object.hasOwn(entries, key)) return undefined;
    return structuredClone(entries[key]) as T;
  }

  async set(key: string, value: T): Promise<void> {
    await this.#load();
    // Snapshot before queueing so later caller mutations cannot change this write.
    const next: Record<string, T> = { ...this.#current(), [key]: structuredClone(value) };
    this.#entries = next;
    await this.#file.write(toFile(next));
  }

  /** Deletes a key; returns true when the key existed. */
  async delete(key: string): Promise<boolean> {
    await this.#load();
    const entries = this.#current();
    if (!Object.hasOwn(entries, key)) return false;
    const next: Record<string, T> = {};
    for (const [k, v] of Object.entries(entries)) {
      if (k !== key) next[k] = v;
    }
    this.#entries = next;
    await this.#file.write(toFile(next));
    return true;
  }

  /** All keys currently stored. */
  async keys(): Promise<string[]> {
    await this.#load();
    return Object.keys(this.#current());
  }

  #current(): Record<string, T> {
    return this.#entries ?? {};
  }

  async #load(): Promise<void> {
    if (this.#entries) return;
    this.#loading ??= (async () => {
      const parsed = await this.#file.read<unknown>();
      this.#entries = parseKvFile<T>(parsed);
    })();
    try {
      await this.#loading;
    } finally {
      this.#loading = undefined;
    }
  }
}

function toFile<T>(entries: Record<string, T>): KvFile<T> {
  return { version: FILE_VERSION, entries };
}

/** Tolerates a bare `{ [key]: T }` object as well as the versioned shape. */
function parseKvFile<T>(raw: unknown): Record<string, T> {
  if (typeof raw !== "object" || raw === null) return {};
  const value = raw as Record<string, unknown>;
  const container = Object.hasOwn(value, "entries") ? value["entries"] : value;
  if (typeof container !== "object" || container === null || Array.isArray(container)) return {};
  const entries: Record<string, T> = {};
  for (const [key, entry] of Object.entries(container as Record<string, unknown>)) {
    if (key === "version") continue;
    if (entry === null || entry === undefined) continue;
    entries[key] = entry as T;
  }
  return entries;
}