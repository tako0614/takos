import { deleteEnv, envObject, getEnv, setEnv } from "@takos/worker-platform-utils/runtime-env";
import { test } from "bun:test";
import { assertEquals } from "@takos/test/assert";

import {
  localWorkerDeps,
  resolveWorkerHeartbeatTtlMs,
  runLocalWorkerIteration,
} from "../worker.ts";

test("resolveWorkerHeartbeatTtlMs uses the default when the env var is missing", () => {
  const previous = getEnv("TAKOS_LOCAL_WORKER_HEARTBEAT_TTL_MS");
  deleteEnv("TAKOS_LOCAL_WORKER_HEARTBEAT_TTL_MS");

  try {
    assertEquals(resolveWorkerHeartbeatTtlMs(), 120_000);
  } finally {
    if (previous === undefined) {
      deleteEnv("TAKOS_LOCAL_WORKER_HEARTBEAT_TTL_MS");
    } else {
      setEnv("TAKOS_LOCAL_WORKER_HEARTBEAT_TTL_MS", previous);
    }
  }
});

test("resolveWorkerHeartbeatTtlMs honors a positive integer env override", () => {
  const previous = getEnv("TAKOS_LOCAL_WORKER_HEARTBEAT_TTL_MS");
  setEnv("TAKOS_LOCAL_WORKER_HEARTBEAT_TTL_MS", "300000");

  try {
    assertEquals(resolveWorkerHeartbeatTtlMs(), 300_000);
  } finally {
    if (previous === undefined) {
      deleteEnv("TAKOS_LOCAL_WORKER_HEARTBEAT_TTL_MS");
    } else {
      setEnv("TAKOS_LOCAL_WORKER_HEARTBEAT_TTL_MS", previous);
    }
  }
});

test("runLocalWorkerIteration returns false when every message queue is empty", async () => {
  const queue = {
    queueName: "takos-runs",
    async receive() {
      return null;
    },
  };

  const worked = await runLocalWorkerIteration({} as never, [queue as never]);

  assertEquals(worked, false);
});

test("the local poller acknowledges success, retries with attempts, and sends exhausted messages to the DLQ", async () => {
  const records = [{ body: "ack" }, { body: "retry", attempts: 2 }];
  const failures: string[] = [];
  const queue = {
    queueName: "takos-runs" as const,
    async receive() {
      return records.shift() ?? null;
    },
    async sendBatch(messages: typeof records) {
      records.push(...messages);
    },
    async send() {},
  };
  const original = localWorkerDeps.queue;
  localWorkerDeps.queue = async (batch) => {
    const message = batch.messages[0];
    if (message.body === "ack") message.ack();
    else if (batch.queue === "takos-runs") message.retry();
    else failures.push(`${batch.queue}:${message.attempts}:${message.body}`);
  };

  try {
    assertEquals(await runLocalWorkerIteration({} as never, [queue]), true);
    assertEquals(records, [{ body: "retry", attempts: 2 }]);
    assertEquals(await runLocalWorkerIteration({} as never, [queue]), true);
    assertEquals(records, [{ body: "retry", attempts: 3 }]);
    assertEquals(await runLocalWorkerIteration({} as never, [queue]), true);
    assertEquals(failures, ["takos-runs-dlq:4:retry"]);
    assertEquals(await runLocalWorkerIteration({} as never, [queue]), false);
  } finally {
    localWorkerDeps.queue = original;
  }
});
