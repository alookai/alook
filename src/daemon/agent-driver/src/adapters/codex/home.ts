/**
 * Codex home / state-directory resolution.
 *
 * Codex stores its config, auth, and session rollouts under a "home" directory.
 * Resolution order:
 *   1. `CODEX_HOME` env var (resolved relative to cwd if not absolute), else
 *   2. `<homeDir>/.codex`.
 *
 * The state and session roots may live either directly under that root or under
 * a nested `.codex/` — callers probe both candidates.
 */
import * as os from "os";
import * as path from "path";
import { readEnvCaseInsensitive } from "../../internal/utils.js";

function readConfiguredCodexHome(env: Readonly<Record<string, string | undefined>>): string | null {
  return readEnvCaseInsensitive(env, "CODEX_HOME") ?? null;
}

export function resolveCodexHomeRootFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  opts: { cwd?: string; defaultHomeDir?: string } = {},
): string {
  const homeDir = opts.defaultHomeDir ?? os.homedir();
  const raw = readConfiguredCodexHome(env);
  if (raw) return path.resolve(opts.cwd ?? process.cwd(), raw.replace(/^~(?=[/\\]|$)/, homeDir));
  return path.join(homeDir, ".codex");
}

export function codexAppServerArgs(env: Readonly<Record<string, string | undefined>>): string[] {
  return readConfiguredCodexHome(env)
    ? ["-c", "cli_auth_credentials_store=file", "app-server", "--listen", "stdio://"]
    : ["app-server", "--listen", "stdio://"];
}
