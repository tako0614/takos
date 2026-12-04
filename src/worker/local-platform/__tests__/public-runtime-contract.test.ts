import { test } from "bun:test";
import { constants } from "node:fs";
import { readFile } from "node:fs/promises";
import { access } from "node:fs/promises";
import path from "node:path";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@takos/test/assert";
import { parse as parseYaml } from "yaml";
import dispatchDefault, { dispatchWorker } from "../../dispatch.ts";
import webDefault, {
  createWebApp,
  getWebApp,
  webApp,
  webWorker,
} from "../../web.ts";
import workerDefault, {
  createWorkerRuntime as createWorkersWorkerRuntime,
} from "../../runtime/worker/index.ts";

const controlRoot = import.meta.dirname!;
const takosRoot = path.resolve(controlRoot, "../../../..");
const sourcePackageRoot = path.join(takosRoot, "src/worker");
const appRoot = sourcePackageRoot;

function read(relativePath: string, root = appRoot): Promise<string> {
  return readFile(path.join(root, relativePath), "utf8");
}

function assertSourceMatches(source: string, pattern: RegExp): void {
  assert(pattern.test(source), `Expected source to match ${pattern}`);
}

test("local Dispatch uses the neutral factory while the Workers facade keeps its default export", async () => {
  const runtime = await read("local-platform/runtime.ts", sourcePackageRoot);
  const core = await read("dispatch-core.ts", sourcePackageRoot);
  const facade = await read("dispatch.ts", sourcePackageRoot);
  const workersAdapter = await read(
    "platform/adapters/workers.ts",
    sourcePackageRoot,
  );

  assertStringIncludes(runtime, 'import("../dispatch-core.ts")');
  assert(!runtime.includes('import("../dispatch.ts")'));
  assert(!core.includes("platform/adapters/workers.ts"));
  assertStringIncludes(
    facade,
    'import { buildWorkersDispatchPlatform } from "./platform/adapters/workers.ts"',
  );
  assertStringIncludes(
    workersAdapter,
    'import type { DispatchEnv } from "../../dispatch-core.ts"',
  );
  assertEquals(dispatchDefault, dispatchWorker);

  const health = await dispatchWorker.fetch(
    new Request("https://tenant.local/health"),
    {
      ADMIN_DOMAIN: "admin.local",
      DISPATCHER: { get: () => ({ fetch: async () => new Response() }) },
      ROUTING_STORE: {},
    } as never,
    {} as never,
  );
  assertEquals(health.status, 200);
  assertEquals(await health.json(), { status: "ok", service: "takos-dispatch" });
});

test("local Web uses the shared factory while the Workers facade keeps its singleton exports", async () => {
  const runtime = await read("local-platform/runtime.ts", sourcePackageRoot);
  const core = await read("web-core.ts", sourcePackageRoot);
  const facade = await read("web.ts", sourcePackageRoot);

  assertEquals(runtime.match(/import\("\.\.\/web-core\.ts"\)/g)?.length, 2);
  assert(!runtime.includes('import("../web.ts")'));
  assert(!core.includes("platform/adapters/workers.ts"));
  assertStringIncludes(
    facade,
    'import { buildWorkersWebPlatform } from "./platform/adapters/workers.ts"',
  );
  assertEquals(webDefault, webWorker);
  assertEquals(getWebApp(), webApp);
  assertEquals(createWebApp(), webApp);
});

test("neutral Web starts without loading Cloudflare executor classes", async () => {
  const program = `
    Bun.plugin({
      name: "deny Cloudflare executor class modules",
      setup(build) {
        build.onLoad(
          { filter: /\\/container-hosts\\/(executor-host|executor-container|container-runtime)\\.ts$/ },
          () => { throw new Error("Neutral Web loaded a Cloudflare executor class"); }
        );
      },
    });
    const { webApp } = await import("./src/worker/web-core.ts");
    if (webApp.routes.length === 0) throw new Error("Web routes are missing");
  `;
  const child = Bun.spawn([process.execPath, "-e", program], {
    cwd: takosRoot,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  assertEquals(exitCode, 0, stderr);
});

test("local background Worker uses the neutral factory while Workers keep the default facade", async () => {
  const local = await read("local-platform/worker.ts", sourcePackageRoot);
  const core = await read("runtime/worker/runtime-factory.ts", sourcePackageRoot);
  const facade = await read("runtime/worker/index.ts", sourcePackageRoot);
  const worker = await read("index.ts", sourcePackageRoot);
  const composition = await read("worker-composition.ts", sourcePackageRoot);
  const cloudflare = await read("cloudflare-entrypoint.ts", sourcePackageRoot);

  assertStringIncludes(
    local,
    'from "../runtime/worker/runtime-factory.ts"',
  );
  assert(!local.includes('from "../runtime/worker/index.ts"'));
  assert(!core.includes("platform/adapters/workers.ts"));
  assertStringIncludes(
    facade,
    'import { buildWorkersWorkerPlatform } from "../../platform/adapters/workers.ts"',
  );
  assertStringIncludes(worker, 'from "./worker-composition.ts"');
  assertStringIncludes(composition, 'from "./runtime/worker/index.ts"');
  assertStringIncludes(cloudflare, 'from "./worker-composition.ts"');
  assertStringIncludes(cloudflare, 'from "./runtime/worker/index.ts"');

  for (const handler of [workerDefault, createWorkersWorkerRuntime()]) {
    assertEquals(typeof handler.fetch, "function");
    assertEquals(typeof handler.queue, "function");
    assertEquals(typeof handler.scheduled, "function");
  }
});

test("Cloudflare entrypoint preserves Worker exports without loading the compatibility entry", async () => {
  const program = String.raw`
    import { mock } from "bun:test";
    class WorkerEntrypoint {}
    mock.module("cloudflare:workers", () => ({ WorkerEntrypoint }));

    let loadCompatibilityEntry = false;
    let loadExecutorHostFacade = false;
    Bun.plugin({
      name: "Cloudflare Worker entrypoint fixture",
      setup(build) {
        build.onLoad({ filter: /\/src\/worker\/index\.ts$/ }, async ({ path }) => {
          if (!loadCompatibilityEntry) {
            throw new Error("Cloudflare entry loaded the compatibility entry");
          }
          return { contents: await Bun.file(path).text(), loader: "ts" };
        });
        build.onLoad({ filter: /\/src\/worker\/runtime\/container-hosts\/executor-host\.ts$/ }, async ({ path }) => {
          if (!loadExecutorHostFacade) {
            throw new Error("Worker binding entry loaded the executor-host compatibility facade");
          }
          return { contents: await Bun.file(path).text(), loader: "ts" };
        });
      },
    });
    const cloudflare = await import("./src/worker/cloudflare-entrypoint.ts");
    loadCompatibilityEntry = true;
    const compatibility = await import("./src/worker/index.ts");
    const bindingClasses = [
      "ExecutorContainerTier1", "ExecutorContainerTier2", "ExecutorContainerTier3",
      "NotificationNotifierDO", "RateLimiterDO", "RoutingDO", "RunNotifierDO",
      "SessionDO", "TakosAgentExecutorContainer",
    ];
    const expected = [
      ...bindingClasses, "createTakosWorker", "default", "TakosEgressEntrypoint",
    ].sort();
    if (JSON.stringify(Object.keys(cloudflare).sort()) !== JSON.stringify(expected)) {
      throw new Error("Unexpected Cloudflare entry exports");
    }
    for (const name of bindingClasses) {
      if (typeof cloudflare[name] !== "function" || cloudflare[name] !== compatibility[name]) {
        throw new Error("Changed binding class " + name);
      }
    }
    if (cloudflare.TakosAgentExecutorContainer !== cloudflare.ExecutorContainerTier1 ||
        cloudflare.createTakosWorker !== compatibility.createTakosWorker ||
        cloudflare.default === compatibility.default) {
      throw new Error("Changed Worker export identity");
    }
    if (!(cloudflare.TakosEgressEntrypoint.prototype instanceof WorkerEntrypoint)) {
      throw new Error("Missing egress entrypoint base");
    }

    loadExecutorHostFacade = true;
    const facade = await import("takos-worker/runtime/container-hosts/executor-host");
    const owner = await import("./src/worker/runtime/container-hosts/executor-container.ts");
    const handler = await import("./src/worker/runtime/container-hosts/executor-host-handler.ts");
    const auth = await import("./src/worker/runtime/container-hosts/executor-auth.ts");
    for (const name of [
      "ExecutorContainerTier1", "ExecutorContainerTier2", "ExecutorContainerTier3",
      "TakosAgentExecutorContainer",
    ]) {
      if (facade[name] !== cloudflare[name] || owner[name] !== cloudflare[name]) {
        throw new Error("Changed executor class identity " + name);
      }
    }
    for (const name of [
      "default", "AgentControlBodyError", "readBoundedAgentControlJson",
      "rejectsLegacySplitFinalization", "revokeRunProxyTokens",
    ]) {
      if (facade[name] !== handler[name]) throw new Error("Changed executor handler export " + name);
    }
    if (facade.getRequiredProxyCapability !== auth.getRequiredProxyCapability) {
      throw new Error("Changed executor scope helper identity");
    }
  `;
  const child = Bun.spawn([process.execPath, "-e", program], {
    cwd: takosRoot,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  const [exitCode, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  assertEquals(exitCode, 0, stderr);
});

test("local public runtime contract - keeps bootstrap and local runtime exports free of loader registration and shim imports", async () => {
  const sourceRuntime = await read(
    "local-platform/runtime.ts",
    sourcePackageRoot,
  );
  const sourceLocalServer = await read(
    "local-platform/local-server.ts",
    sourcePackageRoot,
  );
  const sourceWorker = await read(
    "local-platform/worker.ts",
    sourcePackageRoot,
  );
  const sourceIndex = await read("local-platform/index.ts", sourcePackageRoot);
  const sourceUnifiedEntrypoint = await read(
    "local-platform/unified-entrypoint.ts",
    sourcePackageRoot,
  );

  for (const source of [
    sourceRuntime,
    sourceWorker,
    sourceIndex,
    sourceUnifiedEntrypoint,
  ]) {
    assert(!source.includes("registerNodeResolveLoader"));
    assert(!source.includes("node-resolve-loader"));
    assert(!source.includes("register-loader"));
    assert(!source.includes("cloudflare-workers-shim"));
    assert(!source.includes("cloudflare-containers-shim"));
    assert(!source.includes("miniflare-registry"));
    assert(!source.includes("@cloudflare/containers"));
    assert(!source.includes("./node-runtime.ts"));
    assert(!source.includes("./http-server.ts"));
    assert(!source.includes("./start-server.ts"));
  }

  assert(!sourceRuntime.includes("startLocalFetchServer"));
  assert(!sourceRuntime.includes("startLocalWebServer"));
  assert(!sourceRuntime.includes("startLocalDispatchServer"));
  assert(!sourceRuntime.includes("startLocalRuntimeHostServer"));
  assert(!sourceRuntime.includes("startLocalExecutorHostServer"));
  assert(!sourceRuntime.includes("fetch-server.ts"));

  assertStringIncludes(sourceLocalServer, "startCanonicalLocalServer");
  assertStringIncludes(sourceLocalServer, "startLocalWebServer");
  // The live local stack is ONE worker (unified-entrypoint.ts): the separate
  // dispatch / runtime-host / executor-host process starters are retired.
  assert(!sourceLocalServer.includes("startLocalDispatchServer"));
  assert(!sourceLocalServer.includes("startLocalRuntimeHostServer"));
  assert(!sourceLocalServer.includes("startLocalExecutorHostServer"));
  assertStringIncludes(sourceLocalServer, 'runtime: "node"');
  assertStringIncludes(sourceLocalServer, 'from "./fetch-server.ts"');
  assertStringIncludes(sourceIndex, 'export * from "./runtime.ts"');
  assertStringIncludes(sourceUnifiedEntrypoint, "startUnifiedTakosWorker");

  const sourceFetchServer = await read(
    "local-platform/fetch-server.ts",
    sourcePackageRoot,
  );
  assert(!sourceFetchServer.includes("process.env"));
  assert(!sourceFetchServer.includes("logInfo"));
  assertSourceMatches(
    sourceFetchServer,
    /import\(["']\.\/node-fetch-server\.ts["']\)/,
  );
  assertStringIncludes(sourceFetchServer, "serveNodeFetch");
});

test("local public runtime contract - delegates tenant workloads to an external runtime boundary", async () => {
  const envBuilder = await read(
    "node-platform/env-builder.ts",
    sourcePackageRoot,
  );
  const dispatchResolver = await read(
    "node-platform/resolvers/dispatch-resolver.ts",
    sourcePackageRoot,
  );
  const tenantRuntime = await read(
    "local-platform/tenant-worker-runtime.ts",
    sourcePackageRoot,
  );
  const servicesSchema = await read(
    "infra/db/schema-services.ts",
    sourcePackageRoot,
  );

  assert(!envBuilder.includes("tenant-worker-runtime"));
  assert(!envBuilder.includes("dispatchRegistries"));
  assert(!dispatchResolver.includes("tenant-worker-runtime"));
  assert(!dispatchResolver.includes("createLocalTenantWorkerRuntimeRegistry"));
  assertStringIncludes(
    dispatchResolver,
    "createExternalRuntimeServiceRegistry",
  );
  assertStringIncludes(envBuilder, "resolveRuntimeHostBinding");
  assertStringIncludes(dispatchResolver, "runtimeHost?: ServiceBindingFetcher");
  assert(!envBuilder.includes("path.join(shared.dataDir, 'miniflare'"));
  assert(!envBuilder.includes("miniflare-registry"));
  assert(!envBuilder.includes("createDebugMiniflareFetcherRegistry"));
  assert(!envBuilder.includes("createLocalDebugTenantWorkerRuntimeRegistry"));
  assert(!tenantRuntime.includes("TAKOS_LOCAL_DEBUG_TENANT_RUNTIME"));
  assertStringIncludes(tenantRuntime, 'import("./miniflare-registry.ts")');
  assert(
    !dispatchResolver.includes("miniflare") &&
      !envBuilder.includes("miniflare"),
  );
  assert(!servicesSchema.includes("currentDeploymentId"));
  assert(!servicesSchema.includes("previousDeploymentId"));
});

test("local public runtime contract - publishes canonical local runtime entrypoints from src/worker", async () => {
  const rootPackage = JSON.parse(
    await readFile(path.join(takosRoot, "package.json"), "utf8"),
  ) as {
    scripts?: Record<string, string>;
  };

  assertStringIncludes(
    rootPackage.scripts?.dev ?? "",
    "bun src/worker/local-platform/unified-entrypoint.ts",
  );
  assertStringIncludes(
    await read("local-platform/unified-entrypoint.ts", sourcePackageRoot),
    "startUnifiedTakosWorker",
  );

  await assertRejects(() =>
    access(path.join(takosRoot, "src/local-platform"), constants.F_OK),
  );
  await assertRejects(() =>
    access(
      path.join(sourcePackageRoot, "local-platform-entrypoints"),
      constants.F_OK,
    ),
  );
  await assertRejects(() =>
    access(
      path.join(sourcePackageRoot, "local-platform/run-entrypoint.mjs"),
      constants.F_OK,
    ),
  );
  await assertRejects(() =>
    access(
      path.join(sourcePackageRoot, "local-platform/register-loader.mjs"),
      constants.F_OK,
    ),
  );
  await assertRejects(() =>
    access(
      path.join(sourcePackageRoot, "local-platform/node-runtime.ts"),
      constants.F_OK,
    ),
  );
  await assertRejects(() =>
    access(path.join(appRoot, "src/web-node.ts"), constants.F_OK),
  );
  await assertRejects(() =>
    access(path.join(appRoot, "src/dispatch-node.ts"), constants.F_OK),
  );
  await assertRejects(() =>
    access(path.join(appRoot, "src/runtime-host-node.ts"), constants.F_OK),
  );
  await assertRejects(() =>
    access(path.join(appRoot, "src/executor-host-node.ts"), constants.F_OK),
  );
  await assertRejects(() =>
    access(path.join(appRoot, "src/browser-host-node.ts"), constants.F_OK),
  );
  await assertRejects(() =>
    access(path.join(appRoot, "src/worker-node.ts"), constants.F_OK),
  );
});

test("local public runtime contract - removes the public local runner shim entirely", async () => {
  const removedShims = [
    "node-resolve-loader.mjs",
    "cloudflare-workers-shim.mjs",
    "cloudflare-containers-shim.mjs",
    "public-resolve-loader.mjs",
    "run-public-entrypoint.mjs",
  ];
  // The shims previously lived at src/<name>.mjs. They were briefly moved into
  // src/local-platform/<name>.mjs before deletion, so the contract now covers
  // both locations to keep them from quietly resurfacing in either spot.
  for (const shim of removedShims) {
    await assertRejects(() =>
      access(path.join(sourcePackageRoot, shim), constants.F_OK),
    );
    await assertRejects(() =>
      access(
        path.join(sourcePackageRoot, "local-platform", shim),
        constants.F_OK,
      ),
    );
  }

  await assertRejects(() =>
    access(
      path.join(sourcePackageRoot, "local-platform", "bootstrap.ts"),
      constants.F_OK,
    ),
  );
});

test("local public runtime contract - routes compose and canonical scripts through direct package imports instead of bin indirection or *-node exports", async () => {
  const rootPackage = JSON.parse(
    await readFile(path.join(takosRoot, "package.json"), "utf8"),
  ) as {
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
  };
  const compose = await read("compose.local.yml", takosRoot);
  const composeConfig = parseYaml(compose) as {
    services?: Record<
      string,
      {
        command?: string[];
        build?: { context?: string; dockerfile?: string };
      }
    >;
  };

  assertStringIncludes(
    rootPackage.scripts?.["local:up"] ?? "",
    "compose.local.yml",
  );
  assertStringIncludes(
    rootPackage.scripts?.["local:down"] ?? "",
    "compose.local.yml",
  );
  assert(
    !JSON.stringify(rootPackage.scripts ?? {}).includes(
      "local-platform-entrypoints",
    ),
  );
  assert(
    !JSON.stringify(rootPackage.scripts ?? {}).includes(
      "takos-worker-local-platform",
    ),
  );
  assertEquals(rootPackage.dependencies?.["@hono/node-server"], undefined);

  assertEquals(composeConfig.services?.["takos-worker"]?.command, [
    "bun",
    "run",
    "dev",
  ]);
  assertEquals(composeConfig.services?.takosumi?.command, [
    "bun",
    "core/index.ts",
  ]);
  assertEquals(composeConfig.services?.["takos-agent"]?.build, {
    context: "..",
    dockerfile: "takos/containers/agent/Dockerfile",
  });
  assert(!compose.includes("dev:local:web"));
  assert(!compose.includes("dev:local:dispatch"));
  assert(!compose.includes("dev:local:runtime-host"));
  assert(!compose.includes("dev:local:executor-host"));
  assert(!compose.includes("dev:local:browser-host"));
  assert(!compose.includes("dev:local:worker"));
  assert(!compose.includes("dev:local:oci-orchestrator"));
  assert(!compose.includes("dev:local:web:node"));
  assert(!compose.includes("dev:local:dispatch:node"));
  assert(!compose.includes("dev:local:runtime-host:node"));
  assert(!compose.includes("dev:local:executor-host:node"));
  assert(!compose.includes("dev:local:browser-host:node"));
  assert(!compose.includes("dev:local:worker:node"));
  assert(!compose.includes("dev:local:oci-orchestrator:node"));
});
