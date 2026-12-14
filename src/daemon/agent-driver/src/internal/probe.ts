
import { execFile, execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { homedir } from "os";
import type { ProbeResult } from "./adapter.js";

/**
 * Wall-clock cap for every `--version`/`where`/`which` probe. Kept short: a
 * healthy CLI answers in tens of milliseconds, and each unresponsive driver
 * blocks daemon startup this long — with ~9 runtimes probed sequentially,
 * every second here is a second of user-visible wait.
 */
const PROBE_TIMEOUT_MS = 5000;
const PROBE_OUTPUT_MAX_BYTES = 1024 * 1024;
const ASYNC_VERSION_MAX_BUFFER = 128 * 1024;
const DEFAULT_WIN_PATHEXT = [".exe", ".cmd", ".bat", ".com"] as const;

export interface BinaryProbeFs {
  readonly accessSync?: (filePath: string, mode?: number) => void;
  readonly existsSync?: (filePath: string) => boolean;
  readonly realpathSync?: (filePath: string) => string;
  readonly readFileSync?: (filePath: string, encoding: "utf8") => string;
  readonly statSync?: (filePath: string) => { isFile(): boolean; mtimeMs: number; size: number };
}

export interface ProbeDeps {
  homeDir?: string;
  which?: (cmd: string) => string | null;
  env?: NodeJS.ProcessEnv;
}

export function safeHomeDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, explicit?: string): string {
  if (explicit) return explicit;
  const fromEnv = platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME;
  if (fromEnv) return fromEnv;
  try {
    return homedir();
  } catch {
    return "";
  }
}

type RunnableCandidateFs = {
  existsSync?: (filePath: string) => boolean;
  statSync?: (filePath: string) => { isFile(): boolean };
  accessSync?: (filePath: string, mode?: number) => void;
};

function isRunnableCandidate(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
  fsApi: RunnableCandidateFs = {},
): boolean {
  const existsSyncFn = fsApi.existsSync ?? ((p) => fs.existsSync(p));
  const statSyncFn = fsApi.statSync ?? ((p) => fs.statSync(p));
  const hasMockFs = fsApi.existsSync !== undefined || fsApi.statSync !== undefined;
  const accessSyncFn = fsApi.accessSync ?? (hasMockFs ? undefined : (p: string, m?: number) => fs.accessSync(p, m));
  try {
    if (!existsSyncFn(candidate) || !statSyncFn(candidate).isFile()) return false;
    if (platform !== "win32" && accessSyncFn) accessSyncFn(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure-JS cross-platform PATH scan (honors POSIX `X_OK` and Windows `PATHEXT`).
 * Zero subprocess spawns (`which`/`where` are never invoked).
 */
export function scanCommandOnPath(
  command: string,
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    fs?: BinaryProbeFs;
  } = {},
): string | null {
  if (!command || /[\\/]/.test(command)) return null;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const fsApi = options.fs ?? {};
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  const rawPath = platform === "win32"
    ? Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1]
    : env.PATH;
  if (!rawPath) return null;

  let exts: readonly string[] = [""];
  if (platform === "win32") {
    const rawPathext = Object.entries(env).find(([k]) => k.toLowerCase() === "pathext")?.[1];
    const parsed = rawPathext
      ? rawPathext.split(";").map((ext) => ext.trim().toLowerCase()).filter((ext) => ext.startsWith("."))
      : [];
    exts = parsed.length > 0 ? parsed : DEFAULT_WIN_PATHEXT;
  }

  for (const rawDir of rawPath.split(platform === "win32" ? ";" : ":")) {
    const dir = rawDir.trim();
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = pathApi.join(dir, `${command}${ext}`);
      if (isRunnableCandidate(candidate, platform, fsApi)) return candidate;
    }
  }
  return null;
}

export function resolveCommandOnPath(command: string, deps: ProbeDeps = {}): string | null {
  if (deps.which) return deps.which(command);
  try {
    if (process.platform === "win32") {
      // `where` is a native cmd.exe builtin (PATHEXT-aware, resolves .cmd/.bat
      // shims just like `Get-Command`) that returns in milliseconds. Spawning
      // `powershell -Command` here instead cost 1-3s of interpreter cold-start
      // PER call — with ~9 runtimes probed sequentially at daemon startup /
      // in `detectRuntimes()` tests, that added up to 30s+ wall time.
      const out = execFileSync("where", [command], { encoding: "utf8", timeout: PROBE_TIMEOUT_MS });
      const first = out.split(/\r?\n/).map((line) => line.trim())
        .find((line) => /\.(exe|com|cmd|bat)$/i.test(line));
      return first || null;
    }
    const out = execFileSync("which", [command], { encoding: "utf8", timeout: PROBE_TIMEOUT_MS });
    return out.trim() || null;
  } catch (err) {
    if (process.platform !== "win32" && (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return scanCommandOnPath(command, { platform: process.platform, env: deps.env ?? process.env });
    }
    return null;
  }
}

type VersionProbeResult =
  | { ok: true; version: string }
  | { ok: false; error: string };

export type CommandOutputProbeResult =
  | { ok: true; output: string }
  | { ok: false; error: string };

/**
 * A `--version` line must look like a version to be accepted: it has to contain
 * a digit-dotted token (e.g. `1.2.3`, `v0.4`, `2024.1`). This is the
 * load-bearing defense against a CLI whose `--version` doesn't print a version
 * but instead an interactive prompt or error. A shim can resolve on PATH, exit
 * 0, and print an installation prompt with no version token; it is rejected
 * here rather than surfacing as a bogus "version" on the Runtimes
 * page. The non-interactive spawn options below can't catch it (the shim exits
 * 0 even with stdin closed), so this regex is what draws the line.
 */
function looksLikeVersion(line: string): boolean {
  return /\d+\.\d+/.test(line);
}

function extractVersionLine(stdout: string, stderr = "", maxLength?: number): string | null {
  for (const text of [stdout, stderr]) {
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line && looksLikeVersion(line)) {
        return maxLength && line.length > maxLength ? line.slice(0, maxLength) : line;
      }
    }
  }
  return null;
}

/** True when `command` needs a shell to exec on this platform — Windows
 * can't run a `.cmd`/`.bat` shim (which is what most npm global installs
 * resolve to) directly via `CreateProcess`. Shared by `resolveSpawnSpec`
 * (actual agent spawn) and `probeCommandVersion` (health-check spawn) so the
 * two never disagree about whether a given resolved path is runnable. */
function needsWindowsShimShell(command: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" && /\.(cmd|bat)$/i.test(command);
}

export function quoteWindowsShimCommand(command: string, platform: NodeJS.Platform = process.platform): string {
  return needsWindowsShimShell(command, platform) && /\s/.test(command) ? `"${command}"` : command;
}

/**
 * Actually spawn `<command> --version` and read stdout. Returns `ok: true`
 * only when the child exits 0 AND emits a non-empty first line. A spawn
 * error (ENOENT — vendored binary missing) or a non-zero exit produces
 * `ok: false` with the error code, which callers surface as `status:
 * "unhealthy"` on the driver's `probe()` result.
 *
 * This is deliberately stricter than "does the command resolve on PATH":
 * npm packages sometimes ship a JS wrapper whose `which` succeeds but whose
 * vendored native binary is broken. Requiring `--version` to actually run
 * catches that class of failure at startup instead of at first spawn.
 *
 * Runs through a shell on Windows when `command` is a `.cmd`/`.bat` shim —
 * same detection `resolveSpawnSpec` uses for the real agent spawn. Without
 * this, a runtime whose actual `spawn()` succeeds (because it already
 * routes through `resolveSpawnSpec`) would still probe as `unhealthy` here,
 * hiding an available runtime from the UI.
 */
export function probeCommandVersion(
  command: string,
  args: string[] = [],
  deps: ProbeDeps = {},
  platform: NodeJS.Platform = process.platform,
): VersionProbeResult {
  try {
    const shell = needsWindowsShimShell(command, platform);
    // Run non-interactively: feed empty stdin (`input: ""`) so a CLI that would
    // otherwise block on a prompt can't hang, and set `CI` in the child env
    // (options object only — never mutate `process.env`, per the statelessness
    // rule) so version-aware CLIs skip interactive paths. stdout stays piped
    // (execFileSync returns it) — that's what we parse. A misbehaving shim that
    // ignores all of this and prints a prompt anyway is caught by the
    // `looksLikeVersion` validation below.
    const out = execFileSync(quoteWindowsShimCommand(command, platform), [...args, "--version"], {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      shell,
      input: "",
      env: { ...process.env, CI: "1", ...deps.env },
    });
    const line = out.split("\n")[0]?.trim();
    if (!line) return { ok: false, error: "empty_version_output" };
    if (!looksLikeVersion(line)) return { ok: false, error: "invalid_version_output" };
    return { ok: true, version: line };
  } catch (err) {
    const code =
      (err as NodeJS.ErrnoException | undefined)?.code ??
      (err as { code?: string } | undefined)?.code ??
      "version_probe_failed";
    return { ok: false, error: String(code) };
  }
}

/** Non-blocking async `--version` probe (reuses `looksLikeVersion`, `needsWindowsShimShell`, `PROBE_TIMEOUT_MS`). */
export async function probeCommandVersionAsync(
  command: string,
  args: readonly string[] = [],
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    shimTargetPath?: string | null;
    stopSignal?: AbortSignal;
    maxVersionLength?: number;
  } = {},
): Promise<VersionProbeResult> {
  const platform = options.platform ?? process.platform;
  const baseEnv = options.env ?? process.env;
  let file = command;
  let spawnArgs: string[] = [...args, "--version"];
  if (needsWindowsShimShell(command, platform)) {
    if (options.shimTargetPath && /\.(?:c?js|mjs)$/i.test(options.shimTargetPath)) {
      file = process.execPath;
      spawnArgs = [options.shimTargetPath, ...args, "--version"];
    } else {
      file = Object.entries(baseEnv).find(([k]) => k.toLowerCase() === "comspec")?.[1] || "cmd.exe";
      spawnArgs = ["/d", "/c", command, ...args, "--version"];
    }
  }
  const output = await new Promise<{ ok: true; stdout: string; stderr: string } | { ok: false; error: string }>((resolve) => {
    const child = execFile(
      file,
      spawnArgs,
      { env: { ...baseEnv, CI: "1" }, timeout: PROBE_TIMEOUT_MS, maxBuffer: ASYNC_VERSION_MAX_BUFFER, windowsHide: true, signal: options.stopSignal },
      (error, stdout, stderr) => {
        if (!error) return resolve({ ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
        resolve({ ok: false, error: err.killed || err.signal ? "probe_timeout" : (typeof err.code === "string" ? err.code : "version_probe_failed") });
      },
    );
    child.stdin?.end();
  });
  if (!output.ok) return output;
  const version = extractVersionLine(output.stdout, output.stderr, options.maxVersionLength);
  return version ? { ok: true, version } : { ok: false, error: "invalid_version_output" };
}

export function probeCommandOutput(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): CommandOutputProbeResult {
  try {
    const output = execFileSync(quoteWindowsShimCommand(command, platform), args, {
      encoding: "utf8",
      timeout: PROBE_TIMEOUT_MS,
      maxBuffer: PROBE_OUTPUT_MAX_BYTES,
      shell: needsWindowsShimShell(command, platform),
      stdio: ["pipe", "pipe", "ignore"],
      input: "",
      env: { ...process.env, CI: "1" },
    });
    return { ok: true, output };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "command_probe_failed";
    return { ok: false, error: String(code) };
  }
}

interface SpawnSpec {
  command: string;
  args: string[];
  /** Run through a shell — needed on Windows for `.cmd`/`.bat` shims. */
  shell: boolean;
}

/**
 * Resolve a runtime command into a spawn spec, cross-platform.
 *
 * On Windows, npm-installed CLIs are usually `.cmd` shims that Node can only
 * spawn through a shell; we resolve the real path (PowerShell `Get-Command`,
 * which returns the `.cmd`) and set `shell: true` when it looks like a shim.
 * On POSIX, we resolve via `which` and never need a shell.
 *
 * When `override` is a non-empty string, it takes precedence over the default
 * `command` — that's how `runtimeConfig.command` is honoured uniformly across
 * every driver. If the override looks like an absolute path (or contains a
 * separator) we don't re-resolve via PATH — the caller pointed us at a
 * specific binary and we respect that; otherwise it's still a bare name that
 * needs PATH resolution.
 */
export function resolveUserLocalCliFallback(
  binary: string,
  deps: ProbeDeps = {},
  platform: NodeJS.Platform = process.platform,
  fsApi: RunnableCandidateFs = {},
): string | null {
  const env = deps.env ?? process.env;
  const home = safeHomeDir(platform, env, deps.homeDir);
  const pathApi = platform === "win32" && (!home || !home.startsWith("/")) ? path.win32 : path.posix;
  const ext = platform === "win32" ? ".exe" : "";
  const candidates: string[] = [];

  if (binary === "claude") {
    if (home) {
      candidates.push(pathApi.join(home, ".local", "bin", `claude${ext}`));
      candidates.push(pathApi.join(home, ".claude", "local", `claude${ext}`));
      if (platform === "darwin") {
        candidates.push(pathApi.join(home, "Applications", "Claude Code URL Handler.app", "Contents", "MacOS", "claude"));
      }
    }
    if (platform === "darwin") {
      candidates.push("/Applications/Claude Code URL Handler.app/Contents/MacOS/claude");
    }
  } else if (binary === "opencode") {
    if (home) {
      candidates.push(pathApi.join(home, ".opencode", "bin", `opencode${ext}`));
      candidates.push(pathApi.join(home, ".local", "bin", `opencode${ext}`));
    }
  } else if (binary === "codex") {
    if (platform !== "win32" && home) candidates.push(pathApi.join(home, ".local", "bin", "codex"));
  } else if (binary === "cursor-agent") {
    if (home) candidates.push(pathApi.join(home, ".local", "bin", `cursor-agent${ext}`));
  } else if (binary === "agy") {
    if (platform === "win32") {
      const localAppData =
        Object.entries(env).find(([k]) => k.toLowerCase() === "localappdata")?.[1]?.trim()
        || (home ? path.win32.join(home, "AppData", "Local") : "");
      if (localAppData) candidates.push(path.win32.join(localAppData, "agy", "bin", "agy.exe"));
    } else if (home) {
      candidates.push(pathApi.join(home, ".local", "bin", "agy"));
    }
  }

  for (const candidate of candidates) {
    if (isRunnableCandidate(candidate, platform, fsApi)) return candidate;
  }
  return null;
}

export function resolveSpawnSpec(
  command: string,
  args: string[],
  override?: string,
  deps: ProbeDeps = {},
  platform: NodeJS.Platform = process.platform,
): SpawnSpec {
  const trimmed = override?.trim();
  const target = trimmed && trimmed.length > 0 ? trimmed : command;
  const looksLikePath = trimmed !== undefined && trimmed.length > 0 && /[\\/]/.test(trimmed);
  const resolved = looksLikePath
    ? target
    : (resolveCommandOnPath(target, deps) ?? resolveUserLocalCliFallback(target, deps, platform) ?? target);
  return { command: resolved, args, shell: needsWindowsShimShell(resolved, platform) };
}

export function resolveClaudeCommand(deps: ProbeDeps = {}): string | null {
  return resolveCommandOnPath("claude", deps) ?? resolveUserLocalCliFallback("claude", deps, process.platform);
}

export function probeClaude(deps: ProbeDeps = {}): ProbeResult {
  const command = resolveClaudeCommand(deps);
  if (!command) return { status: "unhealthy", lastError: "not_on_path" };
  const r = probeCommandVersion(command, [], deps);
  if (!r.ok) return { status: "unhealthy", lastError: r.error };
  return { status: "healthy", version: r.version };
}

export function probeCliRuntime(binary: string, deps: ProbeDeps = {}, override?: string): ProbeResult {
  const explicit = override?.trim();
  const command = explicit || resolveCommandOnPath(binary, deps) || resolveUserLocalCliFallback(binary, deps);
  if (!command) return { status: "unhealthy", lastError: "not_on_path" };
  const r = probeCommandVersion(command, [], deps);
  if (!r.ok) return { status: "unhealthy", lastError: r.error };
  return { status: "healthy", version: r.version };
}
