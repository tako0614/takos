import type { ObjectStoreBinding } from "../../../shared/types/bindings.ts";
import { type PersistedMessage, readMessageFromR2 } from "./messages.ts";

const MESSAGE_READ_CONCURRENCY = 20;

type MessageHydrationRow = { id: string; r2Key: string | null };

/** Yield the native batch promise for the caller to await. */
export function* hydrateMessageBatches(
  bucket: ObjectStoreBinding,
  rows: readonly MessageHydrationRow[],
  threadId: string,
  apply: (idx: number, persisted: PersistedMessage) => void,
): Generator<Promise<void[]>, void> {
  const candidates = rows
    .map((row, idx) => ({ idx, key: row.r2Key }))
    .filter((candidate): candidate is { idx: number; key: string } =>
      typeof candidate.key === "string" && candidate.key.length > 0
    );

  for (let i = 0; i < candidates.length; i += MESSAGE_READ_CONCURRENCY) {
    const batch = candidates.slice(i, i + MESSAGE_READ_CONCURRENCY);
    yield Promise.all(
      batch.map(async ({ idx, key }) => {
        const persisted = await readMessageFromR2(bucket, key);
        if (!persisted) return;
        if (persisted.id !== rows[idx].id) return;
        if (persisted.thread_id !== threadId) return;
        apply(idx, persisted);
      }),
    );
  }
}
