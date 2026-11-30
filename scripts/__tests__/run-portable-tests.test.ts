import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGitFixtureCommand } from "./fixtures/git.ts";

async function discoverFixtureTestFiles(root: string): Promise<string[]> {
  const runner = new URL("../run-portable-tests.ts", import.meta.url).href;
  const output = await runGitFixtureCommand(root, [
    process.execPath,
    "--no-env-file",
    "--eval",
    `import { discoverTestFiles } from ${JSON.stringify(runner)};
     console.log(JSON.stringify(await discoverTestFiles(process.cwd())));`,
  ]);
  return JSON.parse(output) as string[];
}

test("test discovery includes tracked and untracked tests but excludes ignored/non-tests", async () => {
  const root = await mkdtemp(join(tmpdir(), "takos-portable-test-discovery-"));
  try {
    await runGitFixtureCommand(root, ["git", "init", "--quiet"]);

    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "node_modules", "fixture"), { recursive: true });
    await writeFile(join(root, ".gitignore"), "ignored.test.ts\nnode_modules/\n");
    await writeFile(join(root, "tracked.test.ts"), "export {};");
    await writeFile(join(root, "src", "untracked.test.ts"), "export {};");
    await writeFile(join(root, "src", "helper.ts"), "export {};");
    await writeFile(join(root, "ignored.test.ts"), "export {};");
    await writeFile(
      join(root, "node_modules", "fixture", "dependency.test.ts"),
      "export {};",
    );

    await runGitFixtureCommand(root, [
      "git", "add", ".gitignore", "tracked.test.ts", "src/helper.ts",
    ]);

    await expect(discoverFixtureTestFiles(root)).resolves.toEqual([
      "src/untracked.test.ts",
      "tracked.test.ts",
    ]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
