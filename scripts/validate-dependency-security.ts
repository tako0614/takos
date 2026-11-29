#!/usr/bin/env -S bun
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

type Advisory = { id: number; severity: string; url: string };
type Audit = Record<string, Advisory[]>;
type Lockfile = {
  lockfileVersion?: number;
  overrides?: { vitepress?: { vite?: string } };
  packages?: Record<string, [string, ...unknown[]]>;
};
type Package = {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  overrides?: Record<string, string>;
};
export type ToolOccurrence = { package: "vite" | "esbuild"; version: string; path: string };
const root = resolve(import.meta.dir, "..");
const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const readLockfile = (): Lockfile =>
  (Bun as unknown as { JSONC: { parse: (source: string) => unknown } }).JSONC.parse(
    readFileSync(resolve(root, "bun.lock"), "utf8"),
  ) as Lockfile;

export function parseAuditOutput(output: string): Audit {
  const parsed: unknown = JSON.parse(output);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) ||
    Object.entries(parsed).some(([name, advisories]) =>
      !name || !Array.isArray(advisories) || advisories.some((advisory) =>
        typeof advisory !== "object" || advisory === null ||
        typeof advisory.id !== "number" ||
        typeof advisory.severity !== "string" ||
        typeof advisory.url !== "string"))) {
    throw new Error("bun audit returned malformed JSON findings");
  }
  return parsed as Audit;
}

export function validateAuditFindings(audit: Audit): string[] {
  const findings = Object.entries(audit).flatMap(([name, advisories]) =>
    advisories.map(({ id, severity, url }) => ({ name, id, severity, url })));
  return findings.length === 0 ? [] : [`unwaived dependency advisories: ${JSON.stringify(findings)}`];
}

function versionParts(version: string): number[] {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version);
  if (!match) throw new Error(`unsupported package version: ${version}`);
  return match.slice(1).map(Number);
}
function versionAtMost(version: string, limit: string): boolean {
  const left = versionParts(version);
  const right = versionParts(limit);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index]! < right[index]!;
  }
  return true;
}
export function validateInstalledToolVersions(occurrences: ToolOccurrence[]): string[] {
  const vulnerable = occurrences.filter(({ package: name, version }) =>
    versionAtMost(version, name === "vite" ? "6.4.2" : "0.24.2"));
  return vulnerable.length === 0 ? [] :
    [`vulnerable installed Vite/esbuild paths: ${JSON.stringify(vulnerable)}`];
}

export function validateLockedTools(lock: Lockfile): string[] {
  const errors: string[] = [];
  if (lock.lockfileVersion !== 3 || lock.overrides?.vitepress?.vite !== "6.4.6" ||
    lock.packages?.vite?.[0] !== "vite@8.4.0" ||
    lock.packages?.vitepress?.[0] !== "vitepress@1.6.4" ||
    lock.packages?.["vitepress/vite"]?.[0] !== "vite@6.4.6" ||
    lock.packages?.["vitepress/vite/esbuild"]?.[0] !== "esbuild@0.25.12") {
    errors.push("bun.lock must contain the exact fixed VitePress subtree and Web Vite");
  }
  const lockedOccurrences: ToolOccurrence[] = Object.entries(lock.packages ?? {}).flatMap(([path, entry]) => {
    const match = /^(vite|esbuild)@(\d+\.\d+\.\d+(?:[-+][^ ]+)?)$/.exec(entry[0] ?? "");
    return match ? [{ package: match[1] as "vite" | "esbuild", version: match[2]!, path: `bun.lock:${path}` }] : [];
  });
  return [...errors, ...validateInstalledToolVersions(lockedOccurrences)];
}

export function validateExpectedToolchain(
  manifest: Package, vitepress: Package, docsVite: Package,
  docsEsbuild: Package, webVite: Package,
): string[] {
  const errors: string[] = [];
  if (manifest.dependencies?.vitepress !== undefined ||
    manifest.devDependencies?.vitepress !== "^1.6.4" ||
    vitepress.name !== "vitepress" || vitepress.version !== "1.6.4") {
    errors.push("VitePress must remain the reviewed 1.6.4 dev dependency");
  }
  if (manifest.overrides?.["vitepress>vite"] !== "6.4.6" ||
    vitepress.dependencies?.vite !== "^5.4.14" ||
    docsVite.name !== "vite" || docsVite.version !== "6.4.6" ||
    docsEsbuild.name !== "esbuild" || docsEsbuild.version !== "0.25.12") {
    errors.push("VitePress must resolve the fixed Vite 6.4.6 / esbuild 0.25.12 subtree");
  }
  if (manifest.devDependencies?.vite !== "8.4.0" ||
    webVite.name !== "vite" || webVite.version !== "8.4.0") {
    errors.push("the direct Web Vite must remain 8.4.0");
  }
  return errors;
}

function collectNodeModules(path: string, logicalPath: string, ancestors: Set<string>): ToolOccurrence[] {
  if (!existsSync(path)) return [];
  const occurrences: ToolOccurrence[] = [];
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.name === ".bin" || entry.name === ".bun") continue;
    const entryPath = resolve(path, entry.name);
    const entryLogical = `${logicalPath}/${entry.name}`;
    if (entry.name.startsWith("@")) {
      if (!entry.isDirectory()) continue;
      for (const scoped of readdirSync(entryPath, { withFileTypes: true })) {
        occurrences.push(...collectPackage(resolve(entryPath, scoped.name), `${entryLogical}/${scoped.name}`, ancestors));
      }
    } else {
      occurrences.push(...collectPackage(entryPath, entryLogical, ancestors));
    }
  }
  return occurrences;
}
function collectPackage(path: string, logicalPath: string, ancestors: Set<string>): ToolOccurrence[] {
  if (!existsSync(path)) return [];
  const real = realpathSync(path);
  if (ancestors.has(real)) return [];
  const nextAncestors = new Set(ancestors).add(real);
  const occurrences: ToolOccurrence[] = [];
  const packagePath = resolve(path, "package.json");
  if (existsSync(packagePath)) {
    const pkg = readJson<Package>(packagePath);
    if ((pkg.name === "vite" || pkg.name === "esbuild") && pkg.version) {
      occurrences.push({ package: pkg.name, version: pkg.version, path: `${logicalPath}/package.json` });
    }
  }
  occurrences.push(...collectNodeModules(resolve(path, "node_modules"), `${logicalPath}/node_modules`, nextAncestors));
  return occurrences;
}

export function validateOfflineToolchain(): string[] {
  return [
    ...validateLockedTools(readLockfile()),
    ...validateInstalledToolVersions(collectNodeModules(resolve(root, "node_modules"), "node_modules", new Set())),
    ...validateExpectedToolchain(
      readJson<Package>(resolve(root, "package.json")),
      readJson<Package>(resolve(root, "node_modules/vitepress/package.json")),
      readJson<Package>(resolve(root, "node_modules/vitepress/node_modules/vite/package.json")),
      readJson<Package>(resolve(root, "node_modules/vitepress/node_modules/vite/node_modules/esbuild/package.json")),
      readJson<Package>(resolve(root, "node_modules/vite/package.json")),
    ),
  ];
}

function validateProductionSanitizerBundle(buildFirst: boolean): string[] {
  if (buildFirst) {
    const build = Bun.spawnSync({ cmd: ["bun", "run", "web:build"], cwd: root, stdout: "pipe", stderr: "pipe" });
    if (build.exitCode !== 0) return [`web production build failed during dependency validation: ${build.stderr.toString().trim()}`];
  }
  const javascript = readdirSync(resolve(root, "dist/assets"))
    .filter((name) => name.endsWith(".js"))
    .map((name) => readFileSync(resolve(root, "dist/assets", name), "utf8")).join("\n");
  const count = javascript.split("takos.monaco-dompurify@3.4.17").length - 1;
  const errors = count === 1 ? [] : [`production bundle must contain exactly one secure Monaco sanitizer proof (received ${count})`];
  if (javascript.includes("DOMPurify 3.2.7")) errors.push("production bundle still contains Monaco's vulnerable DOMPurify 3.2.7");
  return errors;
}

function main(): void {
  const offline = process.argv.includes("--offline");
  const errors = [...validateOfflineToolchain(), ...validateProductionSanitizerBundle(!offline)];
  if (!offline) {
    const result = Bun.spawnSync({ cmd: ["bun", "audit", "--json"], cwd: root, stdout: "pipe", stderr: "pipe" });
    const stdout = result.stdout.toString().trim();
    if (!stdout) throw new Error(`bun audit returned no JSON (exit=${result.exitCode}): ${result.stderr.toString().trim()}`);
    const auditErrors = validateAuditFindings(parseAuditOutput(stdout));
    errors.push(...auditErrors);
    if (result.exitCode !== 0 && auditErrors.length === 0) {
      errors.push(`bun audit failed without findings (exit=${result.exitCode}): ${result.stderr.toString().trim()}`);
    }
  }
  if (errors.length) {
    console.error("Dependency security validation failed:");
    for (const error of errors) console.error(`- ${error}`);
    process.exit(1);
  }
  console.log(offline
    ? "Offline dependency validation passed: fixed lockfile and installed tool paths with sanitizer proof."
    : "Dependency security validation passed: zero audit findings, fixed installed tool paths and sanitizer proof.");
}
if (import.meta.main) main();
