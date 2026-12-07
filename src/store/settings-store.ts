import { DEFAULT_CHAT_SETTINGS, type SettingsStore } from "../core/ports.js";
import type { ChatSettings } from "../core/types.js";
import { JsonKvStore } from "./json-kv-store.js";

/** Per-chat settings in one JSON file; missing chats get the defaults. */
export class JsonSettingsStore implements SettingsStore {
  readonly #kv: JsonKvStore<ChatSettings>;

  constructor(filePath: string) {
    this.#kv = new JsonKvStore<ChatSettings>(filePath);
  }

  async get(chatId: number): Promise<ChatSettings> {
    return { ...DEFAULT_CHAT_SETTINGS, ...(await this.#kv.get(String(chatId))) };
  }

  async update(chatId: number, patch: Partial<ChatSettings>): Promise<ChatSettings> {
    const next = { ...(await this.get(chatId)), ...patch };
    await this.#kv.set(String(chatId), next);
    return next;
  }
}
