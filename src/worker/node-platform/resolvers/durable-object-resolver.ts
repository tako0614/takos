import { getEnv } from "@takos/worker-platform-utils/runtime-env";
/**
 * Durable Object resolver — selects Redis/persistent/in-memory.
 */
import path from "node:path";
import type { DurableObjectNamespace } from "../../shared/types/bindings.ts";
import { createSyncResolverWithRedis } from "./resolver-factory.ts";
import { createInMemoryDurableObjectNamespace } from "../bindings/durable-objects/in-memory.ts";
import { createPersistentDurableObjectNamespace } from "../bindings/durable-objects/persistent.ts";
import { createRedisDurableObjectNamespace } from "../bindings/durable-objects/redis.ts";
import { createSessionDurableObjectNamespace } from "../bindings/durable-objects/session.ts";

const SESSION_DO_REDIS_UNSUPPORTED =
  "Node SessionDO Redis substrate is unsupported; configure in-memory local state";
const SESSION_DO_NON_DURABLE_UNSUPPORTED =
  "Node SessionDO requires a durable backend in production; process-memory state is development-only";

function isProductionShapedEnvironment(): boolean {
  const environment = getEnv("ENVIRONMENT")?.trim().toLowerCase();
  const nodeEnvironment = getEnv("NODE_ENV")?.trim().toLowerCase();
  return environment === "production" || nodeEnvironment === "production";
}

function resolveSessionDurableObject(
  redisUrl: string | null,
  _dataDir: string | null,
): DurableObjectNamespace {
  // Always reject Redis for SessionDO. The generic Redis emulation only
  // exposes storage primitives and has no SessionDO fetch/alarm handler, so
  // accepting it would silently turn authentication state into a fake write.
  if (redisUrl !== null) {
    throw new Error(SESSION_DO_REDIS_UNSUPPORTED);
  }
  if (isProductionShapedEnvironment()) {
    throw new Error(SESSION_DO_NON_DURABLE_UNSUPPORTED);
  }

  // Node development always uses process-local state for SessionDO regardless
  // of `dataDir`; Redis was rejected above. Other Node bindings may use
  // `dataDir` for durable local state, but this adapter deliberately remains
  // process-local until a truthful persistent SessionDO storage implementation
  // exists. Do not imply restart durability.
  return createSessionDurableObjectNamespace();
}

export function resolveDurableObject(
  name: string,
  redisUrl: string | null,
  dataDir: string | null,
) {
  if (name === "session") {
    return resolveSessionDurableObject(redisUrl, dataDir);
  }
  if (getEnv("TAKOS_DISABLE_REDIS_EXTERNALS") === "1") {
    return createInMemoryDurableObjectNamespace();
  }
  return createSyncResolverWithRedis({
    createRedis: (url) => createRedisDurableObjectNamespace(url, name),
    createPersistent: (dir) =>
      createPersistentDurableObjectNamespace(
        path.join(dir, "durable-objects", `${name}.json`),
      ),
    createInMemory: () => createInMemoryDurableObjectNamespace(),
  })(redisUrl, dataDir);
}
