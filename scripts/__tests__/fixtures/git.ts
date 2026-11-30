import { execFile } from "node:child_process";
import { devNull } from "node:os";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Keep repository selection and Git configuration local to the fixture. */
export function gitFixtureEnvironment(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMP,
    TEMP: process.env.TEMP,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
  };
}

export async function runGitFixtureCommand(
  cwd: string,
  [command, ...args]: readonly [string, ...string[]],
): Promise<string> {
  const { stdout } = await execFileAsync(command, args, {
    cwd,
    env: gitFixtureEnvironment(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}
