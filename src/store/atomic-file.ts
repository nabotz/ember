// Shared atomic JSON file I/O for the JSON-file stores.
//
// A write goes to `<file>.tmp` and is then renamed over the target, so a crash
// mid-write can never leave a half-written store behind. Writes on the same
// AtomicJsonFile instance are serialized through a promise chain, so concurrent
// callers can never interleave or lose each other's data.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Serialize a value the way every store on disk expects it (pretty, newline-terminated). */
export function serializeJson(data: unknown): string {
  return `${JSON.stringify(data, null, 2)}\n`;
}

/** Write `contents` to `filePath` atomically, creating the parent directory if needed. */
export async function writeFileAtomic(filePath: string, contents: string): Promise<void> {
  const dir = dirname(filePath);
  if (dir !== "" && dir !== ".") await mkdir(dir, { recursive: true });

  const tmpPath = `${filePath}.tmp`;
  await writeFile(tmpPath, contents, "utf8");
  await rename(tmpPath, filePath);
}

/** Read and parse a JSON file; a missing file yields `undefined`. */
export async function readJsonFile<T>(filePath: string): Promise<T | undefined> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
  if (raw.trim() === "") return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new Error(`corrupt JSON store at ${filePath}: ${(err as Error).message}`);
  }
}

function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * One JSON file with atomic, serialized writes.
 *
 * `write` snapshots the value immediately (serialization happens before the
 * write is queued), so later mutations of the caller's object can never leak
 * into an already-queued write.
 */
export class AtomicJsonFile {
  readonly path: string;
  #chain: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.path = filePath;
  }

  /** Read the current contents, or `undefined` when the file does not exist yet. */
  read<T>(): Promise<T | undefined> {
    return readJsonFile<T>(this.path);
  }

  /** Queue an atomic write; resolves once this write has landed on disk. */
  write(data: unknown): Promise<void> {
    const contents = serializeJson(data);
    const result = this.#chain.then(() => writeFileAtomic(this.path, contents));
    // Keep the chain usable after a failed write: callers still see the rejection.
    this.#chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}