import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const workerRoot = path.resolve(import.meta.dir, "../..");
const entrypoints = ["index.ts", "cloudflare-entrypoint.ts"];

const forbiddenRuntimeModules = [
  "/actions-engine/",
  "/application/services/actions/actions-triggers.ts",
  "/application/services/workflow-runs/commands.ts",
  "/application/services/execution/workflow-run-lifecycle.ts",
];
const forbiddenRuntimeSpecifiers = [
  "actions-engine",
  "application/services/actions/",
  "application/services/execution/workflow-engine",
  "application/services/execution/workflow-job-scheduler",
  "application/services/execution/workflow-run-lifecycle",
] as const;

const moduleSpecifierPattern =
  /(?:from\s*|import\s*\(\s*|import\s*)["']([^"']+)["']/g;

async function resolveRelativeModule(
  importer: string,
  specifier: string,
): Promise<string | null> {
  if (!specifier.startsWith(".")) return null;

  const rawPath = path.resolve(path.dirname(importer), specifier);
  const candidates = path.extname(rawPath)
    ? [rawPath]
    : [`${rawPath}.ts`, path.join(rawPath, "index.ts")];

  for (const candidate of candidates) {
    if (await Bun.file(candidate).exists()) return candidate;
  }
  return null;
}

async function collectReachableModules(root: string): Promise<Set<string>> {
  const reachable = new Set<string>();
  const pending = [root];

  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || reachable.has(current)) continue;
    reachable.add(current);

    const source = await readFile(current, "utf8");
    for (const match of source.matchAll(moduleSpecifierPattern)) {
      const resolved = await resolveRelativeModule(current, match[1]);
      if (resolved && resolved.startsWith(workerRoot)) pending.push(resolved);
    }
  }

  return reachable;
}

test.each(entrypoints)("%s cannot reach retired Actions or workflow queue code", async (entrypoint) => {
  const reachable = await collectReachableModules(path.join(workerRoot, entrypoint));
  const relativeModules = [...reachable].map(
    (file) => `/${path.relative(workerRoot, file).replaceAll(path.sep, "/")}`,
  );

  for (const forbidden of forbiddenRuntimeModules) {
    expect(
      relativeModules,
      `${forbidden} is reachable from src/worker/${entrypoint}`,
    ).not.toContain(forbidden);
  }

  const reachableSources = await Promise.all(
    [...reachable].map((file) => readFile(file, "utf8")),
  );
  expect(
    reachableSources.some((source) => /\bWORKFLOW_QUEUE\b/.test(source)),
    `WORKFLOW_QUEUE is reachable from src/worker/${entrypoint}`,
  ).toBeFalse();

  for (const source of reachableSources) {
    const imports = [...source.matchAll(moduleSpecifierPattern)].map(
      (match) => match[1],
    );
    for (const forbidden of forbiddenRuntimeSpecifiers) {
      expect(
        imports.some((specifier) => specifier.includes(forbidden)),
        `retired runtime specifier '${forbidden}' is reachable from src/worker/${entrypoint}`,
      ).toBeFalse();
    }
  }
});
