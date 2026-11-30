import type {
  RoutingRecord,
  RoutingStore,
  RoutingTarget,
} from "../../../application/services/routing/routing-models.ts";
import { getRedisClient, LOCAL_REDIS_KEY_PREFIX } from "../redis-client.ts";
import { cloneRecord, normalizeHostname } from "./shared.ts";

function routingKey(hostname: string): string {
  return `${LOCAL_REDIS_KEY_PREFIX}:routing:${normalizeHostname(hostname)}`;
}

// Atomic read-modify-write for the routing record version bump. Redis is the
// shared multi-connection backend here, so a get-then-set in the application
// layer is a lost-update race: two concurrent writers to the same hostname
// both read version N and both write N+1, dropping one update and colliding
// the monotonic counter. This Lua script runs GET + compute(version+1) + SET
// as a single atomic server-side operation, so the version bump can never
// interleave with another writer's bump. KEYS[1] is the routing key; ARGV[1]
// is the JSON record body without `version`.
//
// The script reads the existing record's `version`, sets the new record's
// `version` to existing+1 (or 1 when absent), stores it, and returns the
// stored JSON so the caller observes the exact persisted record.
const ROUTING_PUT_SCRIPT = `
local existing = redis.call('GET', KEYS[1])
local nextVersion = 1
if existing then
  local decoded = cjson.decode(existing)
  if decoded and decoded.version then
    nextVersion = decoded.version + 1
  end
end
local record = cjson.decode(ARGV[1])
record.version = nextVersion
local encoded = cjson.encode(record)
redis.call('SET', KEYS[1], encoded)
return encoded
`;

export function createRedisRoutingStore(redisUrl: string): RoutingStore {
  async function getRecord(hostname: string): Promise<RoutingRecord | null> {
    const client = await getRedisClient(redisUrl);
    const raw = await client.get(routingKey(hostname));
    if (!raw) return null;
    return cloneRecord(JSON.parse(raw) as RoutingRecord);
  }

  // The record we pass to the Lua script intentionally omits `version`; the
  // script assigns the authoritative bumped version server-side so concurrent
  // callers cannot collide.
  async function putWithAtomicVersion(
    hostname: string,
    record: Omit<RoutingRecord, "version">,
  ): Promise<RoutingRecord> {
    const client = await getRedisClient(redisUrl);
    const stored = await client.eval(ROUTING_PUT_SCRIPT, {
      keys: [routingKey(hostname)],
      arguments: [JSON.stringify(record)],
    }) as string;
    return JSON.parse(stored) as RoutingRecord;
  }

  return {
    getRecord,
    async putRecord(
      hostname: string,
      target: RoutingTarget,
      updatedAt: number,
    ): Promise<RoutingRecord> {
      return putWithAtomicVersion(hostname, {
        hostname: normalizeHostname(hostname),
        target,
        updatedAt,
      });
    },
    async deleteRecord(
      hostname: string,
      tombstoneTtlMs: number,
      updatedAt: number,
    ): Promise<RoutingRecord> {
      return putWithAtomicVersion(hostname, {
        hostname: normalizeHostname(hostname),
        target: null,
        updatedAt,
        tombstoneUntil: updatedAt + tombstoneTtlMs,
      });
    },
  };
}
