import type { KvStoreBinding } from "../../../shared/types/bindings.ts";
import {
  createLocalKvRecord,
  isLocalKvRecordExpired,
  type LocalKvPutOptions,
  type LocalKvRecord,
  projectLocalKvPage,
  readLocalKvValue,
} from "./record.ts";

export function createInMemoryKvStoreBinding(): KvStoreBinding {
  const values = new Map<string, LocalKvRecord>();

  const kv = {
    async get<T = unknown>(
      key: string,
      arg?: unknown,
    ): Promise<T | string | ArrayBuffer | ReadableStream | null> {
      const record = values.get(key);
      if (!record) return null;
      if (isLocalKvRecordExpired(record)) {
        values.delete(key);
        return null;
      }

      return readLocalKvValue<T>(record, arg);
    },
    async getWithMetadata<T = string>(key: string, arg?: unknown) {
      const value = await kv.get<T>(key, arg);
      const record = values.get(key);
      return {
        value,
        metadata: record?.metadata ?? null,
        cacheStatus: null,
      };
    },
    async put(
      key: string,
      value: string | ArrayBuffer | ReadableStream | ArrayBufferView,
      options?: LocalKvPutOptions,
    ) {
      let text: string;
      if (typeof value === "string") {
        text = value;
      } else if (value instanceof ArrayBuffer) {
        text = new TextDecoder().decode(value);
      } else if (ArrayBuffer.isView(value)) {
        text = new TextDecoder().decode(value);
      } else {
        text = await new Response(value).text();
      }
      values.set(key, createLocalKvRecord(text, options));
    },
    async delete(key: string) {
      values.delete(key);
    },
    async list<Metadata = unknown>(
      options?: { prefix?: string; limit?: number; cursor?: string },
    ) {
      const prefix = options?.prefix ?? "";
      const limit = options?.limit ?? 1000;
      const offset = options?.cursor
        ? Number.parseInt(options.cursor, 10) || 0
        : 0;
      const entries = Array.from(values.entries())
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b));
      return projectLocalKvPage<Metadata>(entries, offset, limit);
    },
  };

  return kv as KvStoreBinding;
}
