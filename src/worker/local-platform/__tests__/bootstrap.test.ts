import {
  deleteEnv,
  envObject,
  getEnv,
  setEnv,
} from "@takos/worker-platform-utils/runtime-env";
import { test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { eq } from "drizzle-orm";
import {
  createLocalDispatchFetchForTests,
  createLocalWebFetchForTests,
} from "../runtime.ts";
import {
  createNodeWebEnv,
  disposeNodePlatformState,
  LOCAL_DEV_DEFAULTS,
} from "../../node-platform/env-builder.ts";
import { createLocalTenantWorkerRuntimeRegistry } from "../tenant-worker-runtime.ts";
import type { WorkerBinding } from "../../application/services/wfp/index.ts";
import { RUN_QUEUE_MESSAGE_VERSION } from "../../shared/types/index.ts";
import { accounts, deployments, getDb } from "../../infra/db/index.ts";
import { services } from "../../infra/db/schema-services.ts";
import { encrypt } from "../../shared/utils/crypto.ts";
import { MockMiniflare } from "./mock-miniflare.ts";

import {
  assertEquals,
  assertObjectMatch,
  assertRejects,
  assertStringIncludes,
} from "@takos/test/assert";
import { assertSpyCalls, stub } from "@takos/test/mock";

const queueMocks = {
  sqsSend: () => Promise.resolve(undefined),
  sqsSendBatch: () => Promise.resolve(undefined),
};

type LocalPlatformTestHooks = {
  __TAKOS_TEST_MINIFLARE__?: { Miniflare: typeof MockMiniflare };
  __TAKOS_TEST_BACKEND_QUEUE_ADAPTER__?: (
    binding: WorkerBinding & { queue_backend?: string },
  ) => {
    send(message: unknown, options?: { delaySeconds?: number }): Promise<void>;
    sendBatch(
      messages: Iterable<{ body: unknown; delaySeconds?: number }>,
    ): Promise<void>;
    receive?(): Promise<{ body: unknown; attempts?: number } | null>;
  } | null;
};

function installBootstrapTestHooks(): () => void {
  const hooks = globalThis as typeof globalThis & LocalPlatformTestHooks;
  const previousMiniflare = hooks.__TAKOS_TEST_MINIFLARE__;
  const previousQueueAdapter = hooks.__TAKOS_TEST_BACKEND_QUEUE_ADAPTER__;
  hooks.__TAKOS_TEST_MINIFLARE__ = { Miniflare: MockMiniflare };
  hooks.__TAKOS_TEST_BACKEND_QUEUE_ADAPTER__ = (binding) => {
    if (binding.queue_backend !== "sqs") {
      return null;
    }
    return {
      send: () => queueMocks.sqsSend(),
      sendBatch: () => queueMocks.sqsSendBatch(),
      receive: () => Promise.resolve(null),
    };
  };
  return () => {
    if (previousMiniflare === undefined) {
      delete hooks.__TAKOS_TEST_MINIFLARE__;
    } else {
      hooks.__TAKOS_TEST_MINIFLARE__ = previousMiniflare;
    }
    if (previousQueueAdapter === undefined) {
      delete hooks.__TAKOS_TEST_BACKEND_QUEUE_ADAPTER__;
    } else {
      hooks.__TAKOS_TEST_BACKEND_QUEUE_ADAPTER__ = previousQueueAdapter;
    }
  };
}

function stubGlobalFetch(handler: (request: Request) => Promise<Response>) {
  return stub(
    globalThis,
    "fetch",
    async (...args: Parameters<typeof globalThis.fetch>) => {
      const [input, init] = args;
      const request =
        input instanceof Request
          ? input
          : new Request(
              input instanceof URL ? input.toString() : String(input),
              init as RequestInit | undefined,
            );
      return await handler(request);
    },
  );
}

function localBootstrapTest(
  name: string,
  fn: () => Promise<void> | void,
  timeout?: number,
): void {
  test(name, async () => {
    const originalVitest = getEnv("VITEST");
    setEnv("VITEST", "1");
    try {
      await fn();
    } finally {
      if (originalVitest === undefined) {
        deleteEnv("VITEST");
      } else {
        setEnv("VITEST", originalVitest);
      }
    }
  }, timeout);
}

type LocalBootstrapEnvContext = {
  tempDataDir: string;
};

function restoreOriginalBootstrapEnv(): void {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      deleteEnv(key);
    } else {
      setEnv(key, value);
    }
  }
}

async function withLocalBootstrapEnv(
  fn: (context: LocalBootstrapEnvContext) => Promise<void>,
): Promise<void> {
  setEnv("ADMIN_DOMAIN", "admin.local");
  setEnv("TENANT_BASE_DOMAIN", "tenant.local");
  deleteEnv("TAKOS_LOCAL_ROUTING_JSON");
  deleteEnv("TAKOS_LOCAL_DISPATCH_TARGETS_JSON");
  deleteEnv("TAKOS_LOCAL_RUNTIME_URL");
  deleteEnv("TAKOS_LOCAL_EXECUTOR_URL");
  tempDataDir = await mkdtemp(path.join(os.tmpdir(), "takos-local-test-"));
  setEnv("TAKOS_LOCAL_DATA_DIR", tempDataDir);
  deleteEnv("AWS_REGION");
  await disposeNodePlatformState({ clearData: true });
  const restoreTestHooks = installBootstrapTestHooks();

  try {
    await fn({ tempDataDir });
  } finally {
    restoreTestHooks();
    restoreOriginalBootstrapEnv();
    await disposeNodePlatformState();
    if (tempDataDir) {
      await rm(tempDataDir, { recursive: true, force: true });
      tempDataDir = null;
    }
  }
}

async function withExplicitMiniflareDispatch<T>(
  env: Awaited<ReturnType<typeof createNodeWebEnv>>,
  dataDir: string,
  routeRefs: readonly string[],
  run: (
    fetch: Awaited<ReturnType<typeof createLocalDispatchFetchForTests>>,
  ) => Promise<T>,
): Promise<T> {
  const runtimeUrl = "http://tenant-runtime.local/";
  setEnv(
    "TAKOS_LOCAL_DISPATCH_TARGETS_JSON",
    JSON.stringify(
      Object.fromEntries(routeRefs.map((ref) => [ref, runtimeUrl])),
    ),
  );
  const registry = await createLocalTenantWorkerRuntimeRegistry({
    dataDir,
    db: env.DB,
    workerBundles: env.WORKER_BUNDLES,
    encryptionKey: env.ENCRYPTION_KEY,
  });
  const upstreamFetch = stubGlobalFetch((request) => {
    assertEquals(new URL(request.url).origin, "http://tenant-runtime.local");
    assertEquals(new URL(request.url).pathname, "/api/demo");
    assertEquals(request.headers.get("X-Forwarded-Host"), "hello.local");
    assertEquals(request.headers.get("X-Tenant-Endpoint"), null);
    const routeRef = request.headers.get("X-Tenant-Worker");
    assertEquals(routeRefs.includes(routeRef ?? ""), true);
    const deploymentId = request.headers.get("X-Tenant-Deployment");
    return registry.get(
      routeRef!,
      deploymentId ? { deploymentId } : undefined,
    ).fetch(request);
  });

  try {
    const fetch = await createLocalDispatchFetchForTests();
    return await run(fetch);
  } finally {
    upstreamFetch.restore();
    await registry.dispose();
  }
}

async function runMiniflareDispatchSmoke(dataDir: string): Promise<{
  status: number;
  body: unknown;
}> {
  setEnv(
    "TAKOS_LOCAL_ROUTING_JSON",
    JSON.stringify({
      "hello.local": {
        type: "deployments",
        deployments: [
          {
            routeRef: "worker-demo-v1",
            weight: 100,
            status: "active",
          },
        ],
      },
    }),
  );

  const env = await createNodeWebEnv();
  await seedTenantWorkerBundle({
    env,
    bundleContent: `
        export default {
          async fetch(request) {
            return new Response(JSON.stringify({
              ok: true,
              worker: 'worker-demo-v1',
              path: new URL(request.url).pathname
            }), {
              headers: { 'Content-Type': 'application/json' }
            });
          }
        };
      `,
  });

  return await withExplicitMiniflareDispatch(
    env,
    dataDir,
    ["worker-demo-v1"],
    async (fetch) => {
      const response = await fetch(new Request("http://hello.local/api/demo"));
      return {
        status: response.status,
        body: await response.json(),
      };
    },
  );
}

async function seedTenantWorkerBundle(params: {
  env: Awaited<ReturnType<typeof createNodeWebEnv>>;
  serviceId?: string;
  routeRef?: string;
  deploymentId?: string;
  artifactRef?: string;
  bundleR2Key?: string;
  bundleContent: string;
  targetJson?: string;
  routingStatus?: "active" | "canary" | "rollback";
  routingWeight?: number;
  version?: number;
  bindingsSnapshot?: WorkerBinding[];
}): Promise<void> {
  const {
    env,
    serviceId = "worker-demo",
    routeRef = "worker-demo",
    deploymentId = "deployment-demo-v1",
    artifactRef = "worker-demo-v1",
    bundleR2Key = "deployments/worker-demo/1/bundle.js",
    bundleContent,
    targetJson = JSON.stringify({
      route_ref: routeRef,
      endpoint: { kind: "service-ref", ref: routeRef },
    }),
    routingStatus = "active",
    routingWeight = 100,
    version = 1,
    bindingsSnapshot,
  } = params;
  const db = getDb(env.DB);
  const resolvedDeploymentId = deploymentId;
  const encryptionKey = env.ENCRYPTION_KEY ?? LOCAL_DEV_DEFAULTS.ENCRYPTION_KEY;
  const bindingsSnapshotEncrypted = bindingsSnapshot?.length
    ? JSON.stringify(
        await encrypt(
          JSON.stringify(bindingsSnapshot),
          encryptionKey,
          resolvedDeploymentId,
        ),
      )
    : null;
  await db
    .insert(accounts)
    .values({
      id: "space-demo",
      type: "workspace",
      status: "active",
      name: "Space Demo",
      slug: "space-demo",
    })
    .run();
  await db
    .insert(services)
    .values({
      id: serviceId,
      accountId: "space-demo",
      serviceType: "app",
      status: "active",
      routeRef,
      activeDeploymentId: resolvedDeploymentId,
    })
    .run();
  await db
    .insert(deployments)
    .values({
      id: resolvedDeploymentId,
      serviceId,
      accountId: "space-demo",
      version,
      artifactRef,
      bundleR2Key,
      runtimeConfigSnapshotJson: "{}",
      bindingsSnapshotEncrypted,
      targetJson,
      status: "active",
      routingStatus,
      routingWeight,
    })
    .run();
  await env.WORKER_BUNDLES?.put(bundleR2Key, bundleContent);
}

const originalEnv = {
  ADMIN_DOMAIN: getEnv("ADMIN_DOMAIN"),
  TENANT_BASE_DOMAIN: getEnv("TENANT_BASE_DOMAIN"),
  TAKOS_LOCAL_ROUTING_JSON: getEnv("TAKOS_LOCAL_ROUTING_JSON"),
  TAKOS_LOCAL_DISPATCH_TARGETS_JSON: getEnv(
    "TAKOS_LOCAL_DISPATCH_TARGETS_JSON",
  ),
  TAKOS_LOCAL_DATA_DIR: getEnv("TAKOS_LOCAL_DATA_DIR"),
  TAKOS_LOCAL_RUNTIME_URL: getEnv("TAKOS_LOCAL_RUNTIME_URL"),
  TAKOS_LOCAL_EXECUTOR_URL: getEnv("TAKOS_LOCAL_EXECUTOR_URL"),
};
let tempDataDir: string | null = null;
localBootstrapTest(
  "local bootstrap - serves takos health without ProviderBinding policy",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const fetch = await createLocalWebFetchForTests();

      const response = await fetch(new Request("http://admin.local/health"));

      assertEquals(response.status, 200);
      await assertEquals(await response.json(), { status: "ok" });
    });
  },
);

localBootstrapTest(
  "local bootstrap - rejects self-hosted production with local defaults",
  async () => {
    const guardedKeys = [
      "ENVIRONMENT",
      "OIDC_ISSUER_URL",
      "OIDC_CLIENT_ID",
      "OIDC_CLIENT_SECRET",
      "PLATFORM_PRIVATE_KEY",
      "PLATFORM_PUBLIC_KEY",
      "ENCRYPTION_KEY",
      "TAKOS_AGENT_START_TOKEN",
    ] as const;
    const previous = Object.fromEntries(
      guardedKeys.map((key) => [key, getEnv(key)]),
    ) as Record<(typeof guardedKeys)[number], string | undefined>;

    try {
      await withLocalBootstrapEnv(async () => {
        setEnv("ENVIRONMENT", "production");
        for (const key of guardedKeys) {
          if (key !== "ENVIRONMENT") deleteEnv(key);
        }

        await assertRejects(
          () => createNodeWebEnv(),
          Error,
          "Self-hosted production requires explicit non-local values",
        );
      });
    } finally {
      for (const key of guardedKeys) {
        const value = previous[key];
        if (value === undefined) {
          deleteEnv(key);
        } else {
          setEnv(key, value);
        }
      }
    }
  },
);

localBootstrapTest(
  "local bootstrap - does not synthesize fake provider credentials in local mode",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const env = await createNodeWebEnv();

      assertEquals(env.CF_ACCOUNT_ID, undefined);
      assertEquals(env.CF_API_TOKEN, undefined);
      assertEquals(env.WFP_DISPATCH_NAMESPACE, undefined);
      assertEquals(env.CF_ZONE_ID, undefined);
    });
  },
);
localBootstrapTest(
  "local bootstrap - allows loopback health checks in local mode",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const fetch = await createLocalWebFetchForTests();

      const response = await fetch(new Request("http://127.0.0.1/health"));

      assertEquals(response.status, 200);
      await assertEquals(await response.json(), { status: "ok" });
    });
  },
);
localBootstrapTest(
  "local bootstrap - allows compose-internal health checks in local mode",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const fetch = await createLocalWebFetchForTests();

      const response = await fetch(new Request("http://control-web/health"));

      assertEquals(response.status, 200);
      await assertEquals(await response.json(), { status: "ok" });
    });
  },
);
localBootstrapTest(
  "local bootstrap - returns 503 when dispatch routing resolves to an unconfigured worker target",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      setEnv(
        "TAKOS_LOCAL_ROUTING_JSON",
        JSON.stringify({
          "hello.local": {
            type: "deployments",
            deployments: [
              {
                routeRef: "tenant-app",
                weight: 100,
                status: "active",
              },
            ],
          },
        }),
      );
      const fetch = await createLocalDispatchFetchForTests();

      const response = await fetch(new Request("http://hello.local/runs"));

      assertEquals(response.status, 503);
      await assertEquals(await response.json(), {
        error: "Local service target not configured",
        worker: "tenant-app",
      });
    });
  },
);
localBootstrapTest(
  "local bootstrap - serves dispatch health in local mode",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const fetch = await createLocalDispatchFetchForTests();

      const response = await fetch(new Request("http://dispatch.local/health"));

      assertEquals(response.status, 200);
      await assertEquals(await response.json(), {
        status: "ok",
        service: "takos-dispatch",
      });
    });
  },
);
localBootstrapTest(
  "local bootstrap - forwards tenant service URL targets in local dispatch config",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      setEnv(
        "TAKOS_LOCAL_ROUTING_JSON",
        JSON.stringify({
          "hello.local": {
            type: "deployments",
            deployments: [
              { routeRef: "tenant-app", weight: 100, status: "active" },
            ],
          },
        }),
      );
      setEnv(
        "TAKOS_LOCAL_DISPATCH_TARGETS_JSON",
        JSON.stringify({
          "tenant-app": "http://worker.internal/base/",
        }),
      );
      const upstreamFetch = stubGlobalFetch((request) => {
        assertEquals(
          request.url,
          "http://worker.internal/base/api/runs?view=full",
        );
        assertEquals(request.headers.get("X-Forwarded-Host"), "hello.local");
        assertEquals(request.headers.get("X-Tenant-Worker"), "tenant-app");
        return Promise.resolve(Response.json({ worker: "tenant-app" }));
      });

      try {
        const fetch = await createLocalDispatchFetchForTests();
        const response = await fetch(
          new Request("http://hello.local/api/runs?view=full"),
        );
        assertSpyCalls(upstreamFetch, 1);
        assertEquals(response.status, 200);
        await assertEquals(await response.json(), { worker: "tenant-app" });
      } finally {
        upstreamFetch.restore();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - forwards dispatch traffic to http-endpoint-set URL targets",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      setEnv(
        "TAKOS_LOCAL_ROUTING_JSON",
        JSON.stringify({
          "hello.local": {
            type: "http-endpoint-set",
            endpoints: [
              {
                name: "oci-public",
                routes: [{ pathPrefix: "/api" }],
                target: {
                  kind: "http-url",
                  baseUrl: "http://worker.internal/base/",
                },
              },
            ],
          },
        }),
      );

      const upstreamFetch = stubGlobalFetch((request) => {
        assertEquals(
          request.url,
          "http://worker.internal/base/api/runs?view=full",
        );
        assertEquals(request.headers.get("X-Forwarded-Host"), "hello.local");
        assertEquals(request.headers.get("X-Tenant-Endpoint"), "oci-public");
        assertEquals(request.headers.get("X-Tenant-Worker"), null);
        return Promise.resolve(new Response("ok-url", { status: 200 }));
      });

      try {
        const fetch = await createLocalDispatchFetchForTests();
        const response = await fetch(
          new Request("http://hello.local/api/runs?view=full"),
        );

        assertSpyCalls(upstreamFetch, 1);
        assertEquals(response.status, 200);
        await assertEquals(await response.text(), "ok-url");
      } finally {
        upstreamFetch.restore();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - dispatches to a locally materialized tenant service via an explicit runtime target",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      const response = await runMiniflareDispatchSmoke(tempDataDir);

      assertEquals(response.status, 200);
      assertEquals(response.body, {
        ok: true,
        worker: "worker-demo-v1",
        path: "/api/demo",
      });
    });
  },
);
localBootstrapTest(
  "local bootstrap - materializes tenant services through an explicit runtime target",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      setEnv(
        "TAKOS_LOCAL_ROUTING_JSON",
        JSON.stringify({
          "hello.local": {
            type: "deployments",
            deployments: [
              {
                routeRef: "worker-demo-v1",
                weight: 100,
                status: "active",
              },
            ],
          },
        }),
      );

      const env = await createNodeWebEnv();
      const db = getDb(env.DB);
      await db
        .insert(accounts)
        .values({
          id: "space-demo",
          type: "workspace",
          status: "active",
          name: "Space Demo",
          slug: "space-demo",
        })
        .run();
      await db
        .insert(services)
        .values({
          id: "worker-demo",
          accountId: "space-demo",
          serviceType: "app",
          status: "active",
          routeRef: "worker-demo",
        })
        .run();
      await db
        .insert(deployments)
        .values({
          id: "deployment-demo-v1",
          serviceId: "worker-demo",
          accountId: "space-demo",
          version: 1,
          artifactRef: "worker-demo-v1",
          bundleR2Key: "deployments/worker-demo/1/bundle.js",
          runtimeConfigSnapshotJson: "{}",
          status: "active",
          routingStatus: "active",
          routingWeight: 100,
        })
        .run();
      await env.WORKER_BUNDLES?.put(
        "deployments/worker-demo/1/bundle.js",
        `
      export default {
        async fetch(request) {
          return new Response(JSON.stringify({
            ok: true,
            worker: 'worker-demo-v1',
            path: new URL(request.url).pathname
          }), {
            headers: { 'Content-Type': 'application/json' }
          });
        }
      };
    `,
      );

      await withExplicitMiniflareDispatch(
        env,
        tempDataDir,
        ["worker-demo-v1"],
        async (fetch) => {
          const response = await fetch(
            new Request("http://hello.local/api/demo"),
          );

          assertEquals(response.status, 200);
          await assertEquals(await response.json(), {
            ok: true,
            worker: "worker-demo-v1",
            path: "/api/demo",
          });
        },
      );
    });
  },
);
localBootstrapTest(
  "local bootstrap - dispatches scheduled events through the canonical local tenant runtime registry",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const env = await createNodeWebEnv();
      await seedTenantWorkerBundle({
        env,
        bundleContent: `
        let lastScheduled = null;
        export default {
          async fetch() {
            return new Response(JSON.stringify({ lastScheduled }), {
              headers: { 'Content-Type': 'application/json' }
            });
          },
          async scheduled(controller) {
            lastScheduled = {
              cron: controller.cron,
              scheduledTime: controller.scheduledTime,
            };
          }
        };
      `,
      });

      const registry = await createLocalTenantWorkerRuntimeRegistry({
        dataDir: tempDataDir,
        db: env.DB,
        workerBundles: env.WORKER_BUNDLES,
        encryptionKey: env.ENCRYPTION_KEY,
      });

      try {
        const scheduledResult = await registry.dispatchScheduled(
          "worker-demo",
          {
            cron: "0 * * * *",
            scheduledTime: new Date("2026-03-25T00:00:00.000Z"),
          },
        );

        assertEquals(typeof scheduledResult.outcome, "string");
        assertEquals(typeof scheduledResult.noRetry, "boolean");

        const response = await registry
          .get("worker-demo")
          .fetch("http://worker-demo/internal/state");
        await assertEquals(await response.json(), {
          lastScheduled: {
            cron: "0 * * * *",
            scheduledTime: Date.parse("2026-03-25T00:00:00.000Z"),
          },
        });
      } finally {
        await registry.dispose();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - dispatches queue events through the canonical local tenant runtime registry",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const env = await createNodeWebEnv();
      await seedTenantWorkerBundle({
        env,
        bundleContent: `
        let lastQueue = null;
        export default {
          async fetch() {
            return new Response(JSON.stringify({ lastQueue }), {
              headers: { 'Content-Type': 'application/json' }
            });
          },
          async queue(batch) {
            lastQueue = {
              queue: batch.queue,
              ids: batch.messages.map((message) => message.id),
              values: batch.messages.map((message) => message.body.value),
            };
            for (const message of batch.messages) message.ack();
          }
        };
      `,
      });

      const registry = await createLocalTenantWorkerRuntimeRegistry({
        dataDir: tempDataDir,
        db: env.DB,
        workerBundles: env.WORKER_BUNDLES,
        encryptionKey: env.ENCRYPTION_KEY,
      });

      try {
        const queueResult = await registry.dispatchQueue(
          "worker-demo",
          "tenant-jobs",
          [
            {
              id: "msg-1",
              timestamp: new Date("2026-03-25T01:00:00.000Z"),
              attempts: 1,
              body: { value: "alpha" },
            },
            {
              id: "msg-2",
              timestamp: new Date("2026-03-25T01:00:01.000Z"),
              attempts: 1,
              body: { value: "beta" },
            },
          ],
        );

        assertEquals(typeof queueResult.outcome, "string");
        assertEquals(typeof queueResult.ackAll, "boolean");

        const response = await registry
          .get("worker-demo")
          .fetch("http://worker-demo/internal/state");
        await assertEquals(await response.json(), {
          lastQueue: {
            queue: "tenant-jobs",
            ids: ["msg-1", "msg-2"],
            values: ["alpha", "beta"],
          },
        });
      } finally {
        await registry.dispose();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - dispatches scheduled events against the selected deployment when stable route refs share a service name",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const env = await createNodeWebEnv();
      await seedTenantWorkerBundle({
        env,
        deploymentId: "deployment-demo-v1",
        artifactRef: "worker-demo-v1",
        bundleR2Key: "deployments/worker-demo/1/bundle.js",
        version: 1,
        bundleContent: `
        let lastScheduled = null;
        export default {
          async fetch() {
            return new Response(JSON.stringify({ worker: 'worker-demo-v1', lastScheduled }), {
              headers: { 'Content-Type': 'application/json' }
            });
          },
          async scheduled(controller) {
            lastScheduled = { worker: 'worker-demo-v1', cron: controller.cron };
          }
        };
      `,
      });
      const db = getDb(env.DB);
      await db
        .insert(deployments)
        .values({
          id: "deployment-demo-v2",
          serviceId: "worker-demo",
          accountId: "space-demo",
          version: 2,
          artifactRef: "worker-demo-v2",
          bundleR2Key: "deployments/worker-demo/2/bundle.js",
          runtimeConfigSnapshotJson: "{}",
          targetJson: JSON.stringify({
            route_ref: "worker-demo",
            endpoint: { kind: "service-ref", ref: "worker-demo" },
          }),
          status: "active",
          routingStatus: "canary",
          routingWeight: 100,
        })
        .run();
      await env.WORKER_BUNDLES?.put(
        "deployments/worker-demo/2/bundle.js",
        `
      let lastScheduled = null;
      export default {
        async fetch() {
          return new Response(JSON.stringify({ worker: 'worker-demo-v2', lastScheduled }), {
            headers: { 'Content-Type': 'application/json' }
          });
        },
        async scheduled(controller) {
          lastScheduled = { worker: 'worker-demo-v2', cron: controller.cron };
        }
      };
    `,
      );

      const registry = await createLocalTenantWorkerRuntimeRegistry({
        dataDir: tempDataDir,
        db: env.DB,
        workerBundles: env.WORKER_BUNDLES,
        encryptionKey: env.ENCRYPTION_KEY,
      });

      try {
        await registry.dispatchScheduled(
          "worker-demo",
          { cron: "*/5 * * * *" },
          {
            deploymentId: "deployment-demo-v2",
          },
        );

        const canaryResponse = await registry
          .get("worker-demo", {
            deploymentId: "deployment-demo-v2",
          })
          .fetch("http://worker-demo/internal/state");
        await assertEquals(await canaryResponse.json(), {
          worker: "worker-demo-v2",
          lastScheduled: { worker: "worker-demo-v2", cron: "*/5 * * * *" },
        });

        const activeResponse = await registry
          .get("worker-demo", {
            deploymentId: "deployment-demo-v1",
          })
          .fetch("http://worker-demo/internal/state");
        await assertEquals(await activeResponse.json(), {
          worker: "worker-demo-v1",
          lastScheduled: null,
        });
      } finally {
        await registry.dispose();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - dispatches queue events against the selected deployment when stable route refs share a service name",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const env = await createNodeWebEnv();
      await seedTenantWorkerBundle({
        env,
        deploymentId: "deployment-demo-v1",
        artifactRef: "worker-demo-v1",
        bundleR2Key: "deployments/worker-demo/1/bundle.js",
        version: 1,
        bundleContent: `
        let lastQueue = null;
        export default {
          async fetch() {
            return new Response(JSON.stringify({ worker: 'worker-demo-v1', lastQueue }), {
              headers: { 'Content-Type': 'application/json' }
            });
          },
          async queue(batch) {
            lastQueue = { worker: 'worker-demo-v1', queue: batch.queue, ids: batch.messages.map((message) => message.id) };
            for (const message of batch.messages) message.ack();
          }
        };
      `,
      });
      const db = getDb(env.DB);
      await db
        .insert(deployments)
        .values({
          id: "deployment-demo-v2",
          serviceId: "worker-demo",
          accountId: "space-demo",
          version: 2,
          artifactRef: "worker-demo-v2",
          bundleR2Key: "deployments/worker-demo/2/bundle.js",
          runtimeConfigSnapshotJson: "{}",
          targetJson: JSON.stringify({
            route_ref: "worker-demo",
            endpoint: { kind: "service-ref", ref: "worker-demo" },
          }),
          status: "active",
          routingStatus: "canary",
          routingWeight: 100,
        })
        .run();
      await env.WORKER_BUNDLES?.put(
        "deployments/worker-demo/2/bundle.js",
        `
      let lastQueue = null;
      export default {
        async fetch() {
          return new Response(JSON.stringify({ worker: 'worker-demo-v2', lastQueue }), {
            headers: { 'Content-Type': 'application/json' }
          });
        },
        async queue(batch) {
          lastQueue = { worker: 'worker-demo-v2', queue: batch.queue, ids: batch.messages.map((message) => message.id) };
          for (const message of batch.messages) message.ack();
        }
      };
    `,
      );

      const registry = await createLocalTenantWorkerRuntimeRegistry({
        dataDir: tempDataDir,
        db: env.DB,
        workerBundles: env.WORKER_BUNDLES,
        encryptionKey: env.ENCRYPTION_KEY,
      });

      try {
        await registry.dispatchQueue(
          "worker-demo",
          "tenant-jobs",
          [
            {
              id: "msg-canary",
              timestamp: new Date("2026-03-25T02:00:00.000Z"),
              attempts: 1,
              body: { value: "gamma" },
            },
          ],
          { deploymentId: "deployment-demo-v2" },
        );

        const canaryResponse = await registry
          .get("worker-demo", {
            deploymentId: "deployment-demo-v2",
          })
          .fetch("http://worker-demo/internal/state");
        await assertEquals(await canaryResponse.json(), {
          worker: "worker-demo-v2",
          lastQueue: {
            worker: "worker-demo-v2",
            queue: "tenant-jobs",
            ids: ["msg-canary"],
          },
        });

        const activeResponse = await registry
          .get("worker-demo", {
            deploymentId: "deployment-demo-v1",
          })
          .fetch("http://worker-demo/internal/state");
        await assertEquals(await activeResponse.json(), {
          worker: "worker-demo-v1",
          lastQueue: null,
        });
      } finally {
        await registry.dispose();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - creates a workflow instance when local tenant workflow invocation is requested",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const env = await createNodeWebEnv();
      await seedTenantWorkerBundle({
        env,
        bindingsSnapshot: [
          {
            type: "workflow",
            name: "RUN_WORKFLOW",
            workflow_name: "runWorkflow",
            class_name: "RunWorkflow",
          },
        ],
        bundleContent: `
        export default {
          async fetch() {
            return new Response('ok');
          }
        };
      `,
      });

      const registry = await createLocalTenantWorkerRuntimeRegistry({
        dataDir: tempDataDir,
        db: env.DB,
        workerBundles: env.WORKER_BUNDLES,
        encryptionKey: env.ENCRYPTION_KEY,
      });

      try {
        const result = await registry.invokeWorkflow("worker-demo", {
          exportName: "runWorkflow",
          payload: { job: "demo" },
        });
        assertEquals(result.workflowName, "runWorkflow");
        assertEquals(result.status, "queued");
        assertEquals(typeof result.id, "string");
      } finally {
        await registry.dispose();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - rejects deployment ids that do not belong to the requested tenant service",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const env = await createNodeWebEnv();
      await seedTenantWorkerBundle({
        env,
        serviceId: "worker-alpha",
        routeRef: "worker-alpha",
        deploymentId: "deployment-alpha-v1",
        artifactRef: "worker-alpha-v1",
        bundleR2Key: "deployments/worker-alpha/1/bundle.js",
        bundleContent: `
        export default {
          async fetch() {
            return new Response('alpha');
          }
        };
      `,
      });

      const registry = await createLocalTenantWorkerRuntimeRegistry({
        dataDir: tempDataDir,
        db: env.DB,
        workerBundles: env.WORKER_BUNDLES,
        encryptionKey: env.ENCRYPTION_KEY,
      });

      try {
        const error = (await assertRejects(async () => {
          await registry
            .get("worker-beta", { deploymentId: "deployment-alpha-v1" })
            .fetch("http://worker-beta/internal/state");
        })) as Error;
        assertStringIncludes(
          (error as Error).message,
          "does not belong to local tenant service worker-beta",
        );
      } finally {
        await registry.dispose();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - materializes local tenant queue producer bindings",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const env = await createNodeWebEnv();
      await seedTenantWorkerBundle({
        env,
        bindingsSnapshot: [
          {
            type: "queue",
            name: "JOBS",
            queue_name: "tenant-jobs",
          },
        ],
        bundleContent: `
        export default {
          async fetch(_request, env) {
            await env.JOBS.send({ value: 'alpha' });
            return Response.json({
              ok: true,
              hasSend: typeof env.JOBS?.send === 'function',
            });
          }
        };
      `,
      });

      const registry = await createLocalTenantWorkerRuntimeRegistry({
        dataDir: tempDataDir,
        db: env.DB,
        workerBundles: env.WORKER_BUNDLES,
        encryptionKey: env.ENCRYPTION_KEY,
      });

      try {
        const response = await registry
          .get("worker-demo")
          .fetch("http://worker-demo/internal/state");
        await assertEquals(await response.json(), {
          ok: true,
          hasSend: true,
        });
      } finally {
        await registry.dispose();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - materializes backend-backed tenant queue producer bindings",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const env = await createNodeWebEnv();
      await seedTenantWorkerBundle({
        env,
        bindingsSnapshot: [
          {
            type: "queue",
            name: "JOBS",
            queue_name: "tenant-jobs",
            queue_backend: "sqs",
            queue_url:
              "https://sqs.ap-northeast-1.amazonaws.com/123456789012/tenant-jobs",
          },
        ],
        bundleContent: `
        export default {
          async fetch(_request, env) {
            await env.JOBS.send({ value: 'beta' });
            return Response.json({
              ok: true,
              hasSend: typeof env.JOBS?.send === 'function',
            });
          }
        };
      `,
      });

      const registry = await createLocalTenantWorkerRuntimeRegistry({
        dataDir: tempDataDir,
        db: env.DB,
        workerBundles: env.WORKER_BUNDLES,
        encryptionKey: env.ENCRYPTION_KEY,
      });

      try {
        const response = await registry
          .get("worker-demo")
          .fetch("http://worker-demo/internal/state");
        await assertEquals(await response.json(), {
          ok: true,
          hasSend: true,
        });
      } finally {
        await registry.dispose();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - materializes local tenant durable object bindings",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const env = await createNodeWebEnv();
      await seedTenantWorkerBundle({
        env,
        bindingsSnapshot: [
          {
            type: "durable_object_namespace",
            name: "COUNTER",
            class_name: "Counter",
          },
        ],
        bundleContent: `
        export class Counter {
          async fetch(request) {
            return Response.json({
              ok: true,
              path: new URL(request.url).pathname,
            });
          }
        }

        export default {
          async fetch(_request, env) {
            const stub = env.COUNTER.get(env.COUNTER.idFromName('alpha'));
            return stub.fetch('http://do/internal/state');
          }
        };
      `,
      });

      const registry = await createLocalTenantWorkerRuntimeRegistry({
        dataDir: tempDataDir,
        db: env.DB,
        workerBundles: env.WORKER_BUNDLES,
        encryptionKey: env.ENCRYPTION_KEY,
      });

      try {
        const response = await registry
          .get("worker-demo")
          .fetch("http://worker-demo/internal/state");
        await assertEquals(await response.json(), {
          ok: true,
          path: "/internal/state",
        });
      } finally {
        await registry.dispose();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - materializes local tenant analytics engine bindings",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const env = await createNodeWebEnv();
      await seedTenantWorkerBundle({
        env,
        bindingsSnapshot: [
          {
            type: "analytics_engine",
            name: "EVENTS",
            dataset: "tenant_events",
          },
        ],
        bundleContent: `
        export default {
          async fetch(_request, env) {
            env.EVENTS.writeDataPoint({
              blobs: ['signup'],
              doubles: [1],
              indexes: ['tenant_events'],
            });
            return Response.json({
              ok: true,
              hasWriteDataPoint: typeof env.EVENTS?.writeDataPoint === 'function',
            });
          }
        };
      `,
      });

      const registry = await createLocalTenantWorkerRuntimeRegistry({
        dataDir: tempDataDir,
        db: env.DB,
        workerBundles: env.WORKER_BUNDLES,
        encryptionKey: env.ENCRYPTION_KEY,
      });

      try {
        const response = await registry
          .get("worker-demo")
          .fetch("http://worker-demo/internal/state");
        await assertEquals(await response.json(), {
          ok: true,
          hasWriteDataPoint: true,
        });
      } finally {
        await registry.dispose();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - disposes a failed Miniflare startup before retrying the deployment",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      const env = await createNodeWebEnv();
      await seedTenantWorkerBundle({
        env,
        bindingsSnapshot: [{
          type: "analytics_engine",
          name: "EVENTS",
          dataset: "tenant_events",
        }],
        bundleContent: `export default { async fetch() { return Response.json({ ok: true }); } };`,
      });

      const startupError = new Error("Miniflare startup rejected");
      let constructed = 0;
      const disposed: number[] = [];
      let signalFailedDispose!: () => void;
      let rejectFailedDispose!: (reason?: unknown) => void;
      const failedDisposeStarted = new Promise<void>((resolve) => {
        signalFailedDispose = resolve;
      });
      const heldFailedDispose = new Promise<void>((_resolve, reject) => {
        rejectFailedDispose = reject;
      });
      class RejectOnceMiniflare {
        ready: Promise<void>;
        private readonly delegate?: MockMiniflare;
        private readonly instance: number;

        constructor(options: ConstructorParameters<typeof MockMiniflare>[0]) {
          this.instance = ++constructed;
          if (this.instance === 1) {
            const analytics = options.serviceBindings
              ?.["__TAKOS_ANALYTICS_EVENTS"];
            this.ready = (async () => {
              if (typeof analytics !== "function") {
                throw new Error("Analytics RPC binding was not projected");
              }
              const response = await analytics(
                new Request("http://analytics/writeDataPoint", {
                  method: "POST",
                  body: JSON.stringify({ indexes: ["startup"] }),
                }),
              );
              assertEquals(response.status, 200);
              throw startupError;
            })();
          } else {
            this.delegate = new MockMiniflare(options);
            this.ready = this.delegate.ready;
          }
        }

        async getWorker(): Promise<unknown> {
          return await this.delegate?.getWorker();
        }

        dispose(): Promise<void> {
          disposed.push(this.instance);
          if (this.instance === 1) {
            signalFailedDispose();
            return heldFailedDispose;
          }
          return this.delegate?.dispose() ?? Promise.resolve();
        }
      }

      const hooks = globalThis as typeof globalThis & LocalPlatformTestHooks;
      const previousMiniflare = hooks.__TAKOS_TEST_MINIFLARE__;
      hooks.__TAKOS_TEST_MINIFLARE__ = {
        Miniflare: RejectOnceMiniflare as unknown as typeof MockMiniflare,
      };
      const otelFetch = stubGlobalFetch(() =>
        Promise.resolve(new Response(null, { status: 200 }))
      );
      const registry = await createLocalTenantWorkerRuntimeRegistry({
        dataDir: tempDataDir,
        db: env.DB,
        workerBundles: env.WORKER_BUNDLES,
        encryptionKey: env.ENCRYPTION_KEY,
        otelEndpoint: "http://otel.invalid/v1/logs",
      });

      let failedFetch: Promise<unknown> | undefined;
      try {
        const fetcher = registry.get("worker-demo");
        failedFetch = assertRejects(() =>
          fetcher.fetch("http://worker-demo/internal/state")
        );
        await failedDisposeStarted;
        const deadline = Symbol("failed startup still awaiting disposal");
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
        let error: unknown;
        try {
          error = await Promise.race([
            failedFetch,
            new Promise<typeof deadline>((resolve) => {
              deadlineTimer = setTimeout(() => resolve(deadline), 1_000);
            }),
          ]);
        } finally {
          clearTimeout(deadlineTimer);
        }
        assertEquals(error, startupError);
        assertEquals(disposed, [1]);

        const response = await fetcher.fetch(
          "http://worker-demo/internal/state",
        );
        assertEquals(response.status, 200);
        await assertEquals(await response.json(), { ok: true });
        assertEquals(constructed, 2);

        await new Promise((resolve) => setTimeout(resolve, 1_100));
        assertSpyCalls(otelFetch, 0);
      } finally {
        if (disposed.includes(1)) {
          rejectFailedDispose(new Error("Miniflare disposal failed"));
        }
        await failedFetch?.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 0));
        try {
          await registry.dispose();
        } finally {
          otelFetch.restore();
          hooks.__TAKOS_TEST_MINIFLARE__ = previousMiniflare;
        }
      }
      assertEquals(disposed, [1, 2]);
    });
  },
  30_000,
);
localBootstrapTest(
  "local bootstrap - materializes local tenant workflow bindings",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const env = await createNodeWebEnv();
      await seedTenantWorkerBundle({
        env,
        bindingsSnapshot: [
          {
            type: "workflow",
            name: "ONBOARDING",
            workflow_name: "onboarding",
            class_name: "OnboardingWorkflow",
          },
        ],
        bundleContent: `
        export default {
          async fetch(_request, env) {
            const instance = await env.ONBOARDING.create({ params: { plan: 'lite' } });
            const status = await instance.status();
            return Response.json({
              ok: true,
              instanceId: instance.id,
              status: status.status,
            });
          }
        };
      `,
      });

      const registry = await createLocalTenantWorkerRuntimeRegistry({
        dataDir: tempDataDir,
        db: env.DB,
        workerBundles: env.WORKER_BUNDLES,
        encryptionKey: env.ENCRYPTION_KEY,
      });

      try {
        const response = await registry
          .get("worker-demo")
          .fetch("http://worker-demo/internal/state");
        const json = (await response.json()) as {
          ok: boolean;
          instanceId: string;
          status: string;
        };
        assertEquals(json.ok, true);
        assertEquals(typeof json.instanceId, "string");
        assertEquals(json.status, "queued");
      } finally {
        await registry.dispose();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - materializes canary worker bundles when routing selects a canary route ref",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      setEnv(
        "TAKOS_LOCAL_ROUTING_JSON",
        JSON.stringify({
          "hello.local": {
            type: "deployments",
            deployments: [
              { routeRef: "worker-demo-v1", weight: 1, status: "active" },
              { routeRef: "worker-demo-v2", weight: 99, status: "canary" },
            ],
          },
        }),
      );

      const env = await createNodeWebEnv();
      const db = getDb(env.DB);
      await db
        .insert(accounts)
        .values({
          id: "space-demo",
          type: "workspace",
          status: "active",
          name: "Space Demo",
          slug: "space-demo",
        })
        .run();
      await db
        .insert(services)
        .values({
          id: "worker-demo",
          accountId: "space-demo",
          serviceType: "app",
          status: "active",
          routeRef: "worker-demo",
          activeDeploymentId: "deployment-demo-v1",
        })
        .run();
      await db
        .insert(deployments)
        .values([
          {
            id: "deployment-demo-v1",
            serviceId: "worker-demo",
            accountId: "space-demo",
            version: 1,
            artifactRef: "worker-demo-v1",
            bundleR2Key: "deployments/worker-demo/1/bundle.js",
            runtimeConfigSnapshotJson: "{}",
            targetJson: JSON.stringify({ route_ref: "worker-demo-v1" }),
            status: "active",
            routingStatus: "active",
            routingWeight: 1,
          },
          {
            id: "deployment-demo-v2",
            serviceId: "worker-demo",
            accountId: "space-demo",
            version: 2,
            artifactRef: "worker-demo-v2",
            bundleR2Key: "deployments/worker-demo/2/bundle.js",
            runtimeConfigSnapshotJson: "{}",
            targetJson: JSON.stringify({ route_ref: "worker-demo-v2" }),
            status: "active",
            routingStatus: "canary",
            routingWeight: 99,
          },
        ])
        .run();
      await env.WORKER_BUNDLES?.put(
        "deployments/worker-demo/1/bundle.js",
        `
      export default {
        async fetch() {
          return new Response(JSON.stringify({ worker: 'worker-demo-v1' }), {
            headers: { 'Content-Type': 'application/json' }
          });
        }
      };
    `,
      );
      await env.WORKER_BUNDLES?.put(
        "deployments/worker-demo/2/bundle.js",
        `
      export default {
        async fetch() {
          return new Response(JSON.stringify({ worker: 'worker-demo-v2' }), {
            headers: { 'Content-Type': 'application/json' }
          });
        }
      };
    `,
      );

      const randomStub = stub(Math, "random", () => 0.99);

      try {
        await withExplicitMiniflareDispatch(
          env,
          tempDataDir,
          ["worker-demo-v1", "worker-demo-v2"],
          async (fetch) => {
            const response = await fetch(
              new Request("http://hello.local/api/demo"),
            );

            assertEquals(response.status, 200);
            await assertEquals(await response.json(), {
              worker: "worker-demo-v2",
            });
          },
        );
      } finally {
        randomStub.restore();
      }
    });
  },
);
localBootstrapTest(
  "local bootstrap - materializes canary worker bundles when weighted targets share a stable service route ref",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      setEnv(
        "TAKOS_LOCAL_ROUTING_JSON",
        JSON.stringify({
          "hello.local": {
            type: "deployments",
            deployments: [
              {
                routeRef: "worker-demo",
                deploymentId: "deployment-demo-v1",
                weight: 1,
                status: "active",
              },
              {
                routeRef: "worker-demo",
                deploymentId: "deployment-demo-v2",
                weight: 99,
                status: "canary",
              },
            ],
          },
        }),
      );

      const env = await createNodeWebEnv();
      const db = getDb(env.DB);
      await db
        .insert(accounts)
        .values({
          id: "space-demo",
          type: "workspace",
          status: "active",
          name: "Space Demo",
          slug: "space-demo",
        })
        .run();
      await db
        .insert(services)
        .values({
          id: "worker-demo",
          accountId: "space-demo",
          serviceType: "app",
          status: "active",
          routeRef: "worker-demo",
          activeDeploymentId: "deployment-demo-v1",
        })
        .run();
      await db
        .insert(deployments)
        .values([
          {
            id: "deployment-demo-v1",
            serviceId: "worker-demo",
            accountId: "space-demo",
            version: 1,
            artifactRef: "worker-demo-v1",
            bundleR2Key: "deployments/worker-demo/1/bundle.js",
            runtimeConfigSnapshotJson: "{}",
            targetJson: JSON.stringify({
              route_ref: "worker-demo",
              endpoint: { kind: "service-ref", ref: "worker-demo" },
            }),
            status: "active",
            routingStatus: "active",
            routingWeight: 1,
          },
          {
            id: "deployment-demo-v2",
            serviceId: "worker-demo",
            accountId: "space-demo",
            version: 2,
            artifactRef: "worker-demo-v2",
            bundleR2Key: "deployments/worker-demo/2/bundle.js",
            runtimeConfigSnapshotJson: "{}",
            targetJson: JSON.stringify({
              route_ref: "worker-demo",
              endpoint: { kind: "service-ref", ref: "worker-demo" },
            }),
            status: "active",
            routingStatus: "canary",
            routingWeight: 99,
          },
        ])
        .run();
      await env.WORKER_BUNDLES?.put(
        "deployments/worker-demo/1/bundle.js",
        `
      export default {
        async fetch() {
          return new Response(JSON.stringify({ worker: 'worker-demo-v1' }), {
            headers: { 'Content-Type': 'application/json' }
          });
        }
      };
    `,
      );
      await env.WORKER_BUNDLES?.put(
        "deployments/worker-demo/2/bundle.js",
        `
      export default {
        async fetch() {
          return new Response(JSON.stringify({ worker: 'worker-demo-v2' }), {
            headers: { 'Content-Type': 'application/json' }
          });
        }
      };
    `,
      );

      const randomStub = stub(Math, "random", () => 0.99);

      try {
        await withExplicitMiniflareDispatch(
          env,
          tempDataDir,
          ["worker-demo"],
          async (fetch) => {
            const response = await fetch(
              new Request("http://hello.local/api/demo"),
            );

            assertEquals(response.status, 200);
            await assertEquals(await response.json(), {
              worker: "worker-demo-v2",
            });
          },
        );
      } finally {
        randomStub.restore();
      }
    });
  },
  15_000,
);
localBootstrapTest(
  "local bootstrap - re-resolves stable service route refs when the active deployment pointer changes",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      setEnv(
        "TAKOS_LOCAL_ROUTING_JSON",
        JSON.stringify({
          "hello.local": {
            type: "deployments",
            deployments: [
              {
                routeRef: "worker-demo",
                weight: 100,
                status: "active",
              },
            ],
          },
        }),
      );

      const env = await createNodeWebEnv();
      const db = getDb(env.DB);
      await db
        .insert(accounts)
        .values({
          id: "space-demo",
          type: "workspace",
          status: "active",
          name: "Space Demo",
          slug: "space-demo",
        })
        .run();
      await db
        .insert(services)
        .values({
          id: "worker-demo",
          accountId: "space-demo",
          serviceType: "app",
          status: "active",
          routeRef: "worker-demo",
          activeDeploymentId: "deployment-demo-v1",
        })
        .run();
      await db
        .insert(deployments)
        .values([
          {
            id: "deployment-demo-v1",
            serviceId: "worker-demo",
            accountId: "space-demo",
            version: 1,
            artifactRef: "worker-demo-v1",
            bundleR2Key: "deployments/worker-demo/1/bundle.js",
            runtimeConfigSnapshotJson: "{}",
            targetJson: JSON.stringify({ route_ref: "worker-demo" }),
            status: "active",
            routingStatus: "active",
            routingWeight: 100,
          },
          {
            id: "deployment-demo-v2",
            serviceId: "worker-demo",
            accountId: "space-demo",
            version: 2,
            artifactRef: "worker-demo-v2",
            bundleR2Key: "deployments/worker-demo/2/bundle.js",
            runtimeConfigSnapshotJson: "{}",
            targetJson: JSON.stringify({ route_ref: "worker-demo" }),
            status: "active",
            routingStatus: "active",
            routingWeight: 100,
          },
        ])
        .run();
      await env.WORKER_BUNDLES?.put(
        "deployments/worker-demo/1/bundle.js",
        `
      export default {
        async fetch() {
          return new Response(JSON.stringify({ worker: 'worker-demo-v1' }), {
            headers: { 'Content-Type': 'application/json' }
          });
        }
      };
    `,
      );
      await env.WORKER_BUNDLES?.put(
        "deployments/worker-demo/2/bundle.js",
        `
      export default {
        async fetch() {
          return new Response(JSON.stringify({ worker: 'worker-demo-v2' }), {
            headers: { 'Content-Type': 'application/json' }
          });
        }
      };
    `,
      );

      await withExplicitMiniflareDispatch(
        env,
        tempDataDir,
        ["worker-demo"],
        async (fetch) => {
          const firstResponse = await fetch(
            new Request("http://hello.local/api/demo"),
          );
          assertEquals(firstResponse.status, 200);
          await assertEquals(await firstResponse.json(), {
            worker: "worker-demo-v1",
          });

          await db
            .update(services)
            .set({ activeDeploymentId: "deployment-demo-v2" })
            .where(eq(services.id, "worker-demo"))
            .run();

          const secondResponse = await fetch(
            new Request("http://hello.local/api/demo"),
          );
          assertEquals(secondResponse.status, 200);
          await assertEquals(await secondResponse.json(), {
            worker: "worker-demo-v2",
          });
        },
      );
    });
  },
  15_000,
);
localBootstrapTest(
  "local bootstrap - persists sqlite, kv, and r2 state across adapter resets when a data dir is configured",
  async () => {
    await withLocalBootstrapEnv(async ({ tempDataDir }) => {
      void tempDataDir;
      const env = await createNodeWebEnv();
      await env.DB.exec(
        "CREATE TABLE IF NOT EXISTS local_check (id INTEGER PRIMARY KEY, value TEXT NOT NULL);",
      );
      await env.DB.prepare("INSERT INTO local_check (value) VALUES (?)")
        .bind("persisted")
        .run();
      await env.HOSTNAME_ROUTING.put("persist.local", "tenant-app");
      await env.TAKOS_OFFLOAD?.put("artifacts/demo.txt", "hello local");
      await env.RUN_QUEUE.send({
        version: RUN_QUEUE_MESSAGE_VERSION,
        runId: "run-1",
        timestamp: 1710000000000,
        model: "gpt-5-mini",
      });

      const queueFile = path.join(tempDataDir!, "queues", "run-queue.json");
      const queueSnapshot = JSON.parse(await readFile(queueFile, "utf8"));

      await disposeNodePlatformState();

      const reloaded = await createNodeWebEnv();
      const row = await reloaded.DB.prepare(
        "SELECT value FROM local_check ORDER BY id DESC LIMIT 1",
      ).first<{ value: string }>();
      const reloadedQueueSnapshot = JSON.parse(
        await readFile(queueFile, "utf8"),
      );

      assertEquals(row, { value: "persisted" });
      await assertEquals(
        await reloaded.HOSTNAME_ROUTING.get("persist.local"),
        "tenant-app",
      );
      await assertEquals(
        await reloaded.TAKOS_OFFLOAD?.get("artifacts/demo.txt")?.then(
          (object: { text: () => Promise<string> } | null) => object?.text(),
        ),
        "hello local",
      );
      assertEquals(queueSnapshot.messages.length, 1);
      assertObjectMatch(queueSnapshot.messages[0].body, { runId: "run-1" });
      assertEquals(reloadedQueueSnapshot.messages.length, 1);
    });
  },
);
