import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  validateAuditFindings,
  validateExpectedToolchain,
  validateInstalledToolVersions,
  validateLockedTools,
  validateOfflineToolchain,
  parseAuditOutput,
} from "../validate-dependency-security.ts";

const manifest = {
  devDependencies: { vitepress: "^1.6.4", vite: "8.4.0" },
  overrides: { "vitepress>vite": "6.4.6" },
};
const vitepress = { name: "vitepress", version: "1.6.4", dependencies: { vite: "^5.4.14" } };
const docsVite = { name: "vite", version: "6.4.6" };
const docsEsbuild = { name: "esbuild", version: "0.25.12" };
const webVite = { name: "vite", version: "8.4.0" };
const installed = [
  { package: "vite" as const, version: "8.4.0", path: "node_modules/vite/package.json" },
  { package: "vite" as const, version: "6.4.6", path: "node_modules/vitepress/node_modules/vite/package.json" },
  { package: "esbuild" as const, version: "0.25.12", path: "node_modules/vitepress/node_modules/vite/node_modules/esbuild/package.json" },
];

const advisory = (severity: string) => ({ id: 1, url: "https://example.invalid/advisory", severity });

describe("dependency security gate", () => {
  test("accepts an empty audit and the exact fixed installed paths", () => {
    expect(validateAuditFindings({})).toEqual([]);
    expect(validateInstalledToolVersions(installed)).toEqual([]);
    expect(validateExpectedToolchain(manifest, vitepress, docsVite, docsEsbuild, webVite)).toEqual([]);
  });

  test("reads the actual installed graph and lockfile without audit network access", () => {
    expect(validateOfflineToolchain()).toEqual([]);
  });

  test("rejects an old Vite in the lockfile even when another path is fixed", () => {
    const source = readFileSync(new URL("../../bun.lock", import.meta.url), "utf8");
    const lock = (Bun as unknown as { JSONC: { parse: (source: string) => unknown } }).JSONC.parse(source) as {
      packages: Record<string, [string, ...unknown[]]>;
    };
    expect(validateLockedTools(lock)).toEqual([]);
    const stale = { ...lock, packages: { ...lock.packages, "vitepress/vite": ["vite@5.4.21"] as [string] } };
    expect(validateLockedTools(stale).length).toBeGreaterThan(0);
  });

  test("rejects every new advisory, including high, critical and moderate", () => {
    for (const severity of ["high", "critical", "moderate"]) {
      expect(validateAuditFindings({ unexpected: [advisory(severity)] }).length).toBeGreaterThan(0);
    }
  });

  test("rejects malformed audit output", () => {
    expect(() => parseAuditOutput("[]")).toThrow();
    expect(() => parseAuditOutput('{"vite":{}}')).toThrow();
    expect(() => parseAuditOutput('{"vite":[{"severity":"high"}]}')).toThrow();
    expect(parseAuditOutput("{}")).toEqual({});
  });

  test("rejects old vulnerable packages at any logical installed path", () => {
    expect(validateInstalledToolVersions([
      ...installed,
      { package: "vite", version: "5.4.21", path: "node_modules/other/node_modules/vite/package.json" },
    ]).length).toBeGreaterThan(0);
    expect(validateInstalledToolVersions([
      ...installed,
      { package: "esbuild", version: "0.21.5", path: "node_modules/other/node_modules/esbuild/package.json" },
    ]).length).toBeGreaterThan(0);
  });

  test("rejects stale VitePress subtree or a changed root Web Vite", () => {
    expect(validateExpectedToolchain(manifest, vitepress, { ...docsVite, version: "5.4.21" }, docsEsbuild, webVite).length).toBeGreaterThan(0);
    expect(validateExpectedToolchain(manifest, vitepress, docsVite, { ...docsEsbuild, version: "0.21.5" }, webVite).length).toBeGreaterThan(0);
    expect(validateExpectedToolchain(manifest, vitepress, docsVite, docsEsbuild, { ...webVite, version: "6.4.6" }).length).toBeGreaterThan(0);
    expect(validateExpectedToolchain({ ...manifest, dependencies: { vitepress: "^1.6.4" } }, vitepress, docsVite, docsEsbuild, webVite).length).toBeGreaterThan(0);
  });

  test("the complete owner gate invokes the offline dependency validator after the build", () => {
    const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(packageJson.scripts.check).toContain("bun run build && bun run validate:dependency-security:offline");
    expect(packageJson.scripts.check).not.toContain("bun run validate:dependency-security &&");
  });
});
