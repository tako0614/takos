/**
 * Message queue resolver — selects SQS/PubSub/Redis/persistent/in-memory per queue.
 */
import path from "node:path";
import type { MessageQueueBinding } from "../../shared/types/bindings.ts";
import { optionalEnv } from "./env-utils.ts";
import { createInMemoryQueue } from "../bindings/queue/in-memory.ts";
import { createPersistentQueue } from "../bindings/queue/persistent.ts";
import { createRedisQueue } from "../bindings/queue/redis.ts";
import {
  LOCAL_QUEUE_NAMES,
  type LocalQueueName,
} from "../bindings/queue/runtime.ts";
import { resolveGoogleCloudProjectFromProcess } from "../../platform/gcp-project.ts";

// ---------------------------------------------------------------------------
// Message queue configuration
// ---------------------------------------------------------------------------

export type QueueName = "RUN" | "INDEX";

const SQS_ENV_MAP: Record<QueueName, string> = {
  RUN: "AWS_SQS_RUN_QUEUE_URL",
  INDEX: "AWS_SQS_INDEX_QUEUE_URL",
};

const PUBSUB_ENV_MAP: Record<QueueName, string> = {
  RUN: "GCP_PUBSUB_RUN_TOPIC",
  INDEX: "GCP_PUBSUB_INDEX_TOPIC",
};

const PUBSUB_SUBSCRIPTION_ENV_MAP: Record<QueueName, string> = {
  RUN: "GCP_PUBSUB_RUN_SUBSCRIPTION",
  INDEX: "GCP_PUBSUB_INDEX_SUBSCRIPTION",
};

const LOGICAL_QUEUE_NAME_MAP: Record<QueueName, LocalQueueName> = {
  RUN: LOCAL_QUEUE_NAMES.run,
  INDEX: LOCAL_QUEUE_NAMES.index,
};

const PERSISTENT_QUEUE_MAP: Record<QueueName, string> = {
  RUN: "run-queue.json",
  INDEX: "index-queue.json",
};

async function tryCreateSqsQueue<T>(
  name: QueueName,
  logicalName: LocalQueueName,
): Promise<MessageQueueBinding<T> | null> {
  const sqsUrl = optionalEnv(SQS_ENV_MAP[name]);
  if (!sqsUrl) return null;
  const { createSqsQueue } = await import("../../adapters/sqs-queue.ts");
  return createSqsQueue<T>({
    region: optionalEnv("AWS_REGION") ?? "us-east-1",
    queueUrl: sqsUrl,
    accessKeyId: optionalEnv("AWS_ACCESS_KEY_ID"),
    secretAccessKey: optionalEnv("AWS_SECRET_ACCESS_KEY"),
    queueName: logicalName,
  });
}

async function tryCreatePubSubQueue<T>(
  name: QueueName,
  logicalName: LocalQueueName,
): Promise<MessageQueueBinding<T> | null> {
  const pubsubTopic = optionalEnv(PUBSUB_ENV_MAP[name]);
  if (!pubsubTopic) return null;
  const { createPubSubQueue } = await import("../../adapters/pubsub-queue.ts");
  return createPubSubQueue<T>({
    projectId: resolveGoogleCloudProjectFromProcess(),
    topicName: pubsubTopic,
    keyFilePath: optionalEnv("GOOGLE_APPLICATION_CREDENTIALS"),
    subscriptionName: optionalEnv(PUBSUB_SUBSCRIPTION_ENV_MAP[name]),
    queueName: logicalName,
  });
}

async function resolveQueueBackend<T>(
  name: QueueName,
  redisUrl: string | null,
  dataDir: string | null,
): Promise<MessageQueueBinding<T>> {
  const logicalName = LOGICAL_QUEUE_NAME_MAP[name];
  const sqs = await tryCreateSqsQueue<T>(name, logicalName);
  if (sqs != null) return sqs;

  const pubsub = await tryCreatePubSubQueue<T>(name, logicalName);
  if (pubsub != null) return pubsub;

  if (redisUrl != null) return createRedisQueue<T>(redisUrl, logicalName);
  if (dataDir != null) {
    return createPersistentQueue<T>(
      path.join(dataDir, "queues", PERSISTENT_QUEUE_MAP[name]),
      logicalName,
    );
  }
  return createInMemoryQueue<T>(logicalName);
}

export async function resolveQueue<T = unknown>(
  name: QueueName,
  redisUrl: string | null,
  dataDir: string | null,
) {
  // Preserve the queue resolver's promise settlement timing.
  return resolveQueueBackend<T>(name, redisUrl, dataDir);
}
