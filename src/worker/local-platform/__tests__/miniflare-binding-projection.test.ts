import { test } from "bun:test";
import { assertEquals } from "@takos/test/assert";
import type { WorkerBinding } from "../../application/services/wfp/index.ts";
import { projectMiniflareBindings } from "../miniflare-binding-projection.ts";
import type { DeploymentRuntimeRecord } from "../miniflare-bindings.ts";

const deployment = {
  id: "deployment-demo",
  serviceId: "worker-demo",
  routeRef: "worker-demo",
  artifactRef: "worker-demo-v1",
  bundleR2Key: "bundle.js",
  wasmR2Key: null,
  runtimeConfigSnapshotJson: "{}",
  bindingsSnapshotEncrypted: null,
  envVarsSnapshotEncrypted: null,
} satisfies DeploymentRuntimeRecord;

test("binding projection keeps persisted options and defers service target choice", async () => {
  const serviceTargets: Record<string, string> = {};
  const calls: string[] = [];
  const request = new Request("http://peer/internal/state");
  const bindingsSnapshot: WorkerBinding[] = [
    { type: "plain_text", name: "LABEL", text: "binding" },
    { type: "d1", name: "DB", database_id: "database-id" },
    { type: "kv_namespace", name: "CACHE", namespace_id: "namespace-id" },
    { type: "r2_bucket", name: "BUCKET", bucket_name: "bucket-name" },
    { type: "queue", name: "JOBS", queue_name: "tenant-jobs", delivery_delay: 3 },
    {
      type: "durable_object_namespace",
      name: "COUNTER",
      class_name: "Counter",
      script_name: "worker-demo",
    },
    { type: "service", name: "PEER", service: "peer-service" },
  ];

  const projection = await projectMiniflareBindings({
    bindingsSnapshot,
    envVars: { LABEL: "env", UNTOUCHED: "kept" },
    deployment,
    options: { db: {} as never, serviceTargets },
    workerPersistRoot: "/root/dev/tmp/tenant-worker-projection-test",
    resolveExternalFetcher(name) {
      calls.push(`external:${name}`);
      return { fetch: async (received) => {
        assertEquals(received, request);
        return new Response("external");
      } };
    },
    getRegistryFetcher(name) {
      calls.push(`registry:${name}`);
      return { fetch: async (received) => {
        assertEquals(received, request);
        return new Response("registry");
      } };
    },
  });

  assertEquals(projection.plainBindings, {
    LABEL: "binding",
    UNTOUCHED: "kept",
  });
  assertEquals(projection.d1Databases, { DB: "database-id" });
  assertEquals(projection.kvNamespaces, { CACHE: "namespace-id" });
  assertEquals(projection.r2Buckets, { BUCKET: "bucket-name" });
  assertEquals(projection.queueProducers, {
    JOBS: { queueName: "tenant-jobs", deliveryDelay: 3 },
  });
  assertEquals(projection.durableObjects, {
    COUNTER: { className: "Counter", scriptName: "worker-demo", useSQLite: true },
  });

  const service = projection.serviceBindings.PEER;
  if (typeof service !== "function") {
    throw new Error("PEER must be a service binding");
  }
  assertEquals((await service(request)).status, 200);
  serviceTargets["peer-service"] = "http://external.local";
  assertEquals(await (await service(request)).text(), "external");
  assertEquals(calls, ["registry:peer-service", "external:peer-service"]);
});
