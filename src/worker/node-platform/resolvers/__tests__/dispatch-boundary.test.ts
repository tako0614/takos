import { test } from "bun:test";
import { deepStrictEqual, equal } from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createExternalRuntimeServiceRegistry } from "../dispatch-resolver.ts";

const workerRoot = fileURLToPath(new URL("../../../", import.meta.url));

async function resolveRelativeImport(
  importer: string,
  specifier: string,
): Promise<string | null> {
  const base = path.resolve(path.dirname(importer), specifier);
  for (
    const candidate of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      path.join(base, "index.ts"),
      path.join(base, "index.tsx"),
    ]
  ) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next TypeScript source candidate.
    }
  }
  return null;
}

function relativeSpecifiers(
  source: string,
  includeDynamicImports: boolean,
): string[] {
  const specifiers: string[] = [];
  const staticImport =
    /\b(?:import|export)\s+(?:type\s+)?(?:[^"'`;]*?\s+from\s+)?["'](\.[^"']+)["']/g;
  const dynamicImport = /\bimport\(\s*["'](\.[^"']+)["']\s*\)/g;
  const patterns = includeDynamicImports
    ? [staticImport, dynamicImport]
    : [staticImport];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      specifiers.push(match[1]);
    }
  }
  return specifiers;
}

async function collectRelativeImportGraph(
  entry: string,
  { includeDynamicImports = true } = {},
): Promise<Set<string>> {
  const pending = [path.join(workerRoot, entry)];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || visited.has(current)) continue;
    visited.add(current);
    const source = await readFile(current, "utf8");
    for (const specifier of relativeSpecifiers(source, includeDynamicImports)) {
      const resolved = await resolveRelativeImport(current, specifier);
      if (resolved && !visited.has(resolved)) pending.push(resolved);
    }
  }
  return new Set(Array.from(visited, (file) => path.relative(workerRoot, file)));
}

test("Node dispatch does not reach the product-local deployment runtime", async () => {
  const graph = await collectRelativeImportGraph("node-platform/env-builder.ts");

  for (
    const forbidden of [
      "local-platform/tenant-worker-runtime.ts",
      "local-platform/miniflare-registry.ts",
      "local-platform/miniflare-bindings.ts",
      "application/services/deployment/service.ts",
      "runtime/queues/deploy-jobs.ts",
    ]
  ) {
    equal(graph.has(forbidden), false, `${forbidden} is reachable`);
  }
});

test("Node database resolution owns its SQL bindings and loads persistent adapters lazily", async () => {
  const entry = "node-platform/resolvers/db-resolver.ts";
  const graph = await collectRelativeImportGraph(entry);
  const eagerGraph = await collectRelativeImportGraph(entry, {
    includeDynamicImports: false,
  });
  const persistentAdapter = "node-platform/bindings/sql/persistent-d1.ts";

  deepStrictEqual(
    [...graph].filter((file) => file.startsWith("local-platform/")),
    [],
  );
  equal(graph.has(persistentAdapter), true, "persistent adapter is unreachable");
  equal(
    eagerGraph.has(persistentAdapter),
    false,
    "persistent adapter loads eagerly",
  );
});

test("Worker runtime migrations stay independent of Node and local startup modules", async () => {
  const graph = await collectRelativeImportGraph(
    "platform/migrations/runtime-migrations.ts",
  );
  const hostModules = [...graph].filter((file) =>
    file.startsWith("node-platform/") || file.startsWith("local-platform/")
  );
  deepStrictEqual(hostModules, []);
});

for (
  const { resolver, binding, cloudAdapters } of [
    {
      resolver: "kv",
      binding: "kv",
      cloudAdapters: ["dynamo-kv-store", "firestore-kv-store"],
    },
    {
      resolver: "bucket",
      binding: "object-store",
      cloudAdapters: ["s3-object-store", "gcs-object-store"],
    },
    {
      resolver: "queue",
      binding: "queue",
      cloudAdapters: ["sqs-queue", "pubsub-queue"],
    },
  ]
) {
  test(`Node ${resolver} resolution uses its own bindings and loads cloud adapters lazily`, async () => {
    const entry = `node-platform/resolvers/${resolver}-resolver.ts`;
    const graph = await collectRelativeImportGraph(entry);
    const eagerGraph = await collectRelativeImportGraph(entry, {
      includeDynamicImports: false,
    });

    deepStrictEqual(
      [...graph].filter((file) => file.startsWith("local-platform/")),
      [],
    );
    for (const adapter of ["in-memory", "persistent"]) {
      const file = `node-platform/bindings/${binding}/${adapter}.ts`;
      equal(eagerGraph.has(file), true, `${file} is not an eager dependency`);
    }
    for (const adapter of cloudAdapters) {
      const file = `adapters/${adapter}.ts`;
      equal(graph.has(file), true, `${file} is unreachable`);
      equal(eagerGraph.has(file), false, `${file} loads eagerly`);
    }
  });
}

for (const resolver of ["durable-object", "routing"]) {
  test(`Node ${resolver} resolution does not load local startup modules`, async () => {
    const graph = await collectRelativeImportGraph(
      `node-platform/resolvers/${resolver}-resolver.ts`,
    );
    deepStrictEqual(
      [...graph].filter((file) => file.startsWith("local-platform/")),
      [],
    );
  });
}

test("Node dispatch fails closed when no external runtime target is configured", async () => {
  const registry = createExternalRuntimeServiceRegistry({});
  const response = await registry.get("capsule-worker").fetch(
    new Request("https://tenant.example.test/"),
  );

  equal(response.status, 503);
  deepStrictEqual(await response.json(), {
    error: "Local service target not configured",
    worker: "capsule-worker",
  });
});
