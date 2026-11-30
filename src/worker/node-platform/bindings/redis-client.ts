// Node queue and routing bindings share this connection lifecycle.
import { createClient } from "redis";
import { logWarn } from "../../shared/utils/logger.ts";

export type RedisClient = ReturnType<typeof createClient>;
type RedisClientFactory = typeof createClient;

export const LOCAL_REDIS_KEY_PREFIX = "takos:local";

type RedisClientState = {
  url: string;
  clientPromise: Promise<RedisClient>;
};

let redisClientState: RedisClientState | null = null;
let redisClientFactory: RedisClientFactory = createClient;

async function closeRedisClient(client: RedisClient): Promise<void> {
  const typedClient = client as RedisClient & {
    isOpen?: boolean;
    close?: () => Promise<void> | void;
    destroy?: () => void;
  };
  if (typedClient.isOpen === false) return;
  if (typedClient.close) {
    await Promise.resolve(typedClient.close()).catch((e) => {
      logWarn("Redis client close failed (non-critical)", {
        module: "redis-bindings",
        error: e instanceof Error ? e.message : String(e),
      });
    });
    return;
  }
  try {
    typedClient.destroy?.();
  } catch (e) {
    // Already-closed sockets during local smoke cleanup are expected.
    logWarn("Redis client destroy failed (non-critical)", {
      module: "redis-bindings",
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

export async function getRedisClient(redisUrl: string): Promise<RedisClient> {
  if (redisClientState?.url !== redisUrl) {
    if (redisClientState) {
      void redisClientState.clientPromise.then((client) =>
        closeRedisClient(client)
      ).catch((e) => {
        logWarn("Failed to close previous Redis client (non-critical)", {
          module: "redis-bindings",
          error: e instanceof Error ? e.message : String(e),
        });
      });
    }

    redisClientState = {
      url: redisUrl,
      clientPromise: redisClientFactory({ url: redisUrl }).connect(),
    };
  }

  return redisClientState.clientPromise;
}

export async function disposeRedisClient(): Promise<void> {
  if (!redisClientState) return;
  const state = redisClientState;
  redisClientState = null;
  await state.clientPromise.then((client) => closeRedisClient(client)).catch(
    (e) => {
      logWarn("Failed to dispose Redis client (non-critical)", {
        module: "redis-bindings",
        error: e instanceof Error ? e.message : String(e),
      });
    },
  );
}

export function resetRedisClientForTests(): void {
  void disposeRedisClient();
}

export function setRedisClientFactoryForTests(
  factory: RedisClientFactory | null,
): void {
  void disposeRedisClient();
  redisClientFactory = factory ?? createClient;
}
