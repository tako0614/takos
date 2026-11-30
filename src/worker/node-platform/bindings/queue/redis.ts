import type { MessageQueueBinding } from "../../../shared/types/bindings.ts";
import { logWarn } from "../../../shared/utils/logger.ts";
import {
  getRedisClient,
  LOCAL_REDIS_KEY_PREFIX,
  type RedisClient,
} from "../redis-client.ts";
import type { LocalQueue, LocalQueueRecord } from "./runtime.ts";

type QueueRecord<T = unknown> = LocalQueueRecord<T>;

function queueKey(queueName: string): string {
  return `${LOCAL_REDIS_KEY_PREFIX}:queue:${queueName}`;
}

async function loadQueueRecords<T>(
  client: RedisClient,
  queueName: string,
): Promise<Array<QueueRecord<T>>> {
  const rawRecords = await client.lRange(queueKey(queueName), 0, -1);
  return rawRecords.map((record) => JSON.parse(record) as QueueRecord<T>);
}

export function createRedisQueue<T = unknown>(
  redisUrl: string,
  queueName: string,
): MessageQueueBinding<T> {
  const sent: Array<QueueRecord<T>> = [];
  let loadPromise: Promise<void> | null = null;

  async function ensureLoaded(): Promise<void> {
    if (!loadPromise) {
      loadPromise = (async () => {
        const client = await getRedisClient(redisUrl);
        const records = await loadQueueRecords<T>(client, queueName);
        sent.splice(0, sent.length, ...records);
      })();
    }
    await loadPromise;
  }

  async function appendRecord(record: QueueRecord<T>): Promise<void> {
    const client = await getRedisClient(redisUrl);
    await client.rPush(queueKey(queueName), JSON.stringify(record));
    sent.push(record);
  }

  const queue: LocalQueue<T> = {
    queueName: queueName as LocalQueue<T>["queueName"],
    sent,
    async send(message: T, options?: unknown) {
      await ensureLoaded();
      await appendRecord({ body: message, options });
    },
    async sendBatch(messages: Iterable<unknown>) {
      await ensureLoaded();
      for (const message of messages) {
        await appendRecord(message as QueueRecord<T>);
      }
    },
    async receive() {
      await ensureLoaded();
      const client = await getRedisClient(redisUrl);
      // Redis is the source of truth for queue contents: the returned record is
      // parsed directly from the atomic lPop. The `sent` array is only a
      // best-effort local mirror for introspection and is not load-bearing, so
      // we keep it FIFO-consistent with the lPop via a cheap shift instead of
      // an O(n) JSON.stringify scan (which also mis-matched duplicate bodies).
      const rawRecord = await client.lPop(queueKey(queueName));
      if (!rawRecord) return null;
      const record = JSON.parse(rawRecord) as QueueRecord<T>;
      if (sent.length > 0) {
        sent.shift();
      }
      return record;
    },
  };

  void ensureLoaded().catch((e) => {
    logWarn("Redis queue initial load failed (non-critical)", {
      module: "redis-bindings",
      error: e instanceof Error ? e.message : String(e),
    });
  });

  return queue;
}
