import type { KvStoreBinding } from "../../../shared/types/bindings.ts";
import { readJsonFile, writeJsonFile } from "../json-state.ts";
import {
  createLocalKvRecord,
  isLocalKvRecordExpired,
  type LocalKvPutOptions,
  type LocalKvRecord,
  projectLocalKvPage,
  readLocalKvValue,
} from "./record.ts";

type KvState = Record<string, LocalKvRecord>;

export function createPersistentKvStoreBinding(
  filePath: string,
): KvStoreBinding {
  let cache: KvState | null = null;

  async function loadState(): Promise<KvState> {
    if (cache) return cache;
    cache = await readJsonFile<KvState>(filePath, {});
    return cache;
  }

  async function flushState(): Promise<void> {
    if (!cache) return;
    await writeJsonFile(filePath, cache);
  }

  async function getRecord(key: string): Promise<LocalKvRecord | null> {
    const state = await loadState();
    const record = state[key];
    if (!record) return null;
    if (isLocalKvRecordExpired(record)) {
      delete state[key];
      await flushState();
      return null;
    }
    return record;
  }

  const kv = {
    async get<T = unknown>(
      key: string,
      arg?: unknown,
    ): Promise<T | string | ArrayBuffer | ReadableStream | null> {
      const record = await getRecord(key);
      if (!record) return null;

      return readLocalKvValue<T>(record, arg);
    },
    async getWithMetadata<T = string>(key: string, arg?: unknown) {
      const record = await getRecord(key);
      if (!record) {
        return { value: null, metadata: null, cacheStatus: null };
      }
      const value = await kv.get<T>(key, arg);
      return {
        value,
        metadata: record.metadata ?? null,
        cacheStatus: null,
      };
    },
    async put(
      key: string,
      value: string | ArrayBuffer | ReadableStream | ArrayBufferView,
      options?: LocalKvPutOptions,
    ) {
      const state = await loadState();
      let text: string;
      if (typeof value === "string") {
        text = value;
      } else if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
        text = new TextDecoder().decode(value);
      } else {
        text = await new Response(value).text();
      }

      state[key] = createLocalKvRecord(text, options);
      await flushState();
    },
    async delete(key: string) {
      const state = await loadState();
      delete state[key];
      await flushState();
    },
    async list<Metadata = unknown>(
      options?: { prefix?: string; limit?: number; cursor?: string },
    ) {
      const state = await loadState();
      const prefix = options?.prefix ?? "";
      const limit = options?.limit ?? 1000;
      const offset = options?.cursor
        ? Number.parseInt(options.cursor, 10) || 0
        : 0;
      const entries = Object.entries(state)
        .filter(([key, record]) =>
          key.startsWith(prefix) &&
          !isLocalKvRecordExpired(record)
        )
        .sort(([a], [b]) => a.localeCompare(b));
      return projectLocalKvPage<Metadata>(entries, offset, limit);
    },
  };

  return kv as KvStoreBinding;
}
