
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { homedir } from "os";
import type { ProbeResult } from "./adapter.js";
import { appendFallbackPathDir } from "./spawn-env.js";

/**
 * Wall-clock cap for every `--version`/`where`/`which` probe. Kept short on
 * POSIX (5s) since healthy CLIs answer in tens of milliseconds, with a 10s
 * ceiling on Windows so cold Defender real-time scanning on first execution
 * does not report a healthy binary as ETIMEDOUT.
 */
const POSIX_PROBE_TIMEOUT_MS = 5000;
const WINDOWS_PROBE_TIMEOUT_MS = 10_000;
const PROBE_OUTPUT_MAX_BYTES = 1024 * 1024;

function probeTimeoutMs(platform: NodeJS.Platform = process.platform): number {
  return platform === "win32" ? WINDOWS_PROBE_TIMEOUT_MS : POSIX_PROBE_TIMEOUT_MS;
}

export interface ProbeDeps {
  homeDir?: string;
  which?: (cmd: string) => string | null;
  env?: NodeJS.ProcessEnv;
  existsSync?: (filePath: string) => boolean;
  readFileSync?: (filePath: string, encoding: "utf8") => string;
}

function isRunnablePosixFile(candidate: string): boolean {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function scanPosixPath(command: string, pathValue: string | undefined): string | null {
  if (!pathValue || !command || /[\\/]/.test(command)) return null;
  for (const rawDir of pathValue.split(":")) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const candidate = path.posix.join(dir, command);
    if (isRunnablePosixFile(candidate)) return candidate;
  }
  return null;
}

function mergeProbePathOverrides(
  overrides?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      const upper = key.toUpperCase();
      for (const existing of Object.keys(merged)) {
        if (existing.toUpperCase() === upper) delete merged[existing];
      }
      if (value !== undefined) merged[key] = value;
    }
  }
  const withFallback = appendFallbackPathDir(merged, path.dirname(process.execPath), platform);
  const pathKey = Object.keys(withFallback).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  return { ...overrides, ...(withFallback[pathKey] !== undefined ? { [pathKey]: withFallback[pathKey] } : {}) };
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
      const out = execFileSync("where", [command], { encoding: "utf8", env: scrubbedProbeEnv(deps.env), timeout: probeTimeoutMs("win32"), windowsHide: true });
      const first = out.split(/\r?\n/).map((line) => line.trim())
        .find((line) => /\.(exe|com|cmd|bat)$/i.test(line));
      return first || null;
    }
    const out = execFileSync("which", [command], { encoding: "utf8", env: scrubbedProbeEnv(deps.env), timeout: probeTimeoutMs(process.platform) });
    return out.trim() || null;
  } catch (err) {
    if (process.platform !== "win32" && (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return scanPosixPath(command, deps.env?.PATH ?? process.env.PATH);
    }
    return null;
  }
}

function firstExistingPath(candidates: string[], existsFn: (p: string) => boolean = fs.existsSync): string | null {
  for (const c of candidates) {
    if (c && existsFn(c)) return c;
  }
  return null;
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
    const fullArgs = [...args, "--version"];
    if (shell) assertSafeWindowsShellArgs(command, fullArgs);
    // Run non-interactively: feed empty stdin (`input: ""`) so a CLI that would
    // otherwise block on a prompt can't hang, and set `CI` in the child env
    // (options object only — never mutate `process.env`, per the statelessness
    // rule) so version-aware CLIs skip interactive paths. stdout stays piped
    // (execFileSync returns it) — that's what we parse. A misbehaving shim that
    // ignores all of this and prints a prompt anyway is caught by the
    // `looksLikeVersion` validation below.
    const out = execFileSync(quoteWindowsShimCommand(command, platform), fullArgs, {
      encoding: "utf8",
      timeout: probeTimeoutMs(platform),
      shell,
      input: "",
      windowsHide: true,
      env: scrubbedProbeEnv(mergeProbePathOverrides(deps.env, platform)),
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

export function probeCommandOutput(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): CommandOutputProbeResult {
  try {
    const shell = needsWindowsShimShell(command, platform);
    if (shell) assertSafeWindowsShellArgs(command, args);
    const output = execFileSync(quoteWindowsShimCommand(command, platform), args, {
      encoding: "utf8",
      timeout: probeTimeoutMs(platform),
      maxBuffer: PROBE_OUTPUT_MAX_BYTES,
      shell,
      stdio: ["pipe", "pipe", "ignore"],
      input: "",
      windowsHide: true,
      env: scrubbedProbeEnv(mergeProbePathOverrides(undefined, platform)),
    });
    return { ok: true, output };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "command_probe_failed";
    return { ok: false, error: String(code) };
  }
}

function resolveHomePath(relativePath: string, deps: ProbeDeps = {}): string {
  return path.join(deps.homeDir || process.env.HOME || ".", relativePath);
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
export function extractWindowsShimTargets(
  shimPath: string,
  readFileSyncFn: (p: string, enc: "utf8") => string = (p, enc) => fs.readFileSync(p, enc),
): string[] {
  if (!/\.(?:cmd|bat)$/i.test(shimPath)) return [];
  let content: string;
  try {
    content = readFileSyncFn(shimPath, "utf8").slice(0, 4_096);
  } catch {
    return [];
  }
  const dir = path.win32.dirname(shimPath);
  const out = new Set<string>();
  const re = /"%(?:~dp0|dp0%)[\\/]?([^"]+)"|%(?:~dp0|dp0%)[\\/]?([^\s"']+)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    const rel = (match[1] ?? match[2] ?? "").replace(/[\\/]+/g, "\\").replace(/^\\+/, "");
    if (rel && (/\.(?:c?js|mjs|exe)$/i.test(rel) || /(?:^|\\)node_modules\\/i.test(rel))) {
      out.add(path.win32.resolve(dir, rel));
    }
  }
  return [...out];
}

function readEnvValueCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value?.trim()) return value.trim();
  }
  return undefined;
}

export function resolveUserLocalCliFallback(
  binary: string,
  deps: ProbeDeps = {},
  platform: NodeJS.Platform = process.platform,
): string | null {
  const env = deps.env ?? process.env;
  const home = deps.homeDir
    || (platform === "win32" ? readEnvValueCaseInsensitive(env, "USERPROFILE") || readEnvValueCaseInsensitive(env, "HOME") : env.HOME)
    || homedir();
  const existsFn = deps.existsSync ?? fs.existsSync;
  const joinForBase = (base: string, ...segs: string[]) =>
    /^[A-Za-z]:|\\/.test(base) ? path.win32.join(base, ...segs) : path.posix.join(base, ...segs);
  if (platform === "win32") {
    if (binary === "claude") {
      return firstExistingPath([joinForBase(home, ".local", "bin", "claude.exe")], existsFn);
    }
    if (binary === "devin") {
      const localAppData = readEnvValueCaseInsensitive(env, "LOCALAPPDATA") || joinForBase(home, "AppData", "Local");
      return firstExistingPath([
        joinForBase(localAppData, "devin", "cli", "devin.exe"),
        joinForBase(home, ".local", "bin", "devin.exe"),
      ], existsFn);
    }
    if (binary === "agy") {
      const localAppData = readEnvValueCaseInsensitive(env, "LOCALAPPDATA") || joinForBase(home, "AppData", "Local");
      const appData = readEnvValueCaseInsensitive(env, "APPDATA") || joinForBase(home, "AppData", "Roaming");
      return firstExistingPath([
        joinForBase(localAppData, "agy", "bin", "agy.exe"),
        joinForBase(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
        joinForBase(localAppData, "Programs", "Antigravity", "bin", "agy.cmd"),
        joinForBase(home, ".local", "bin", "agy.exe"),
        joinForBase(appData, "npm", "agy.cmd"),
        joinForBase(appData, "npm", "agy.exe"),
      ], existsFn);
    }
    return null;
  }
  const candidates = binary === "claude"
    ? [joinForBase(home, ".local", "bin", "claude"), joinForBase(home, ".claude", "local", "claude")]
    : binary === "opencode"
      ? [joinForBase(home, ".opencode", "bin", "opencode"), joinForBase(home, ".local", "bin", "opencode")]
      : binary === "cursor-agent"
        ? [joinForBase(home, ".local", "bin", "cursor-agent")]
        : binary === "agy"
          ? [joinForBase(home, ".local", "bin", "agy")]
          : binary === "devin"
            ? [joinForBase(home, ".local", "bin", "devin")]
            : [];
  const checkPosix = deps.existsSync ?? isRunnablePosixFile;
  for (const candidate of candidates) {
    if (checkPosix(candidate)) return candidate;
  }
  if (binary === "claude" && platform === "darwin") {
    return firstExistingPath([
      resolveHomePath("Applications/Claude Code URL Handler.app/Contents/MacOS/claude", deps),
      "/Applications/Claude Code URL Handler.app/Contents/MacOS/claude",
    ], existsFn);
  }
  return null;
}

export const SAFE_MODEL_ARG_RE = /^[A-Za-z0-9@][A-Za-z0-9._:/@+=,\-[\]]{0,127}$/;
export const SAFE_EFFORT_ARG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export const SAFE_SESSION_ID_ARG_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,255}$/;
export const SAFE_DISALLOWED_TOOLS_ARG_RE = /^[A-Za-z0-9_*,.:/() -]{1,1024}$/;
const WINDOWS_SHELL_METACHAR_RE = /[&|<>^%!`\r\n\0]/;
const ALLOWED_QUOTED_SHELL_ARGS = new Set(['{"fastMode":true}']);

export function assertSafeDriverArg(label: string, value: string, pattern: RegExp): string {
  if (!pattern.test(value)) {
    throw new Error(`Invalid ${label} argument: contains disallowed characters`);
  }
  return value;
}

export function assertSafeWindowsShellArgs(command: string, args: readonly string[]): void {
  const fail = (message: string): never => {
    throw Object.assign(new Error(message), { code: "unsafe_windows_shell_args" });
  };
  if (WINDOWS_SHELL_METACHAR_RE.test(command) || command.includes('"')) {
    fail("Refusing to invoke Windows shell with unsafe command characters");
  }
  for (const arg of args) {
    if (WINDOWS_SHELL_METACHAR_RE.test(arg)) {
      fail("Refusing to invoke Windows shell with shell metacharacters in arguments");
    }
    if (arg.includes('"') && !ALLOWED_QUOTED_SHELL_ARGS.has(arg)) {
      fail("Refusing to invoke Windows shell with quoted argument");
    }
  }
}

function resolveWindowsShimDirectSpec(
  shimPath: string,
  args: string[],
  deps: ProbeDeps,
  platform: NodeJS.Platform,
): SpawnSpec | null {
  if (!needsWindowsShimShell(shimPath, platform)) return null;
  const existsFn = deps.existsSync ?? fs.existsSync;
  const targets = extractWindowsShimTargets(shimPath, deps.readFileSync);
  const jsTarget = targets.find((target) => /\.(?:c?js|mjs)$/i.test(target) && existsFn(target));
  if (jsTarget) {
    const siblingNode = path.win32.join(path.win32.dirname(shimPath), "node.exe");
    const nodeCmd =
      existsFn(siblingNode)
        ? siblingNode
        : (resolveCommandOnPath("node", deps)
          ?? (process.platform === "win32" && /node\.exe$/i.test(process.execPath) ? process.execPath : null));
    if (nodeCmd) {
      return { command: nodeCmd, args: [jsTarget, ...args], shell: false };
    }
  }
  const exeTarget = targets.find(
    (target) => /\.exe$/i.test(target) && !/(?:^|[\\/])node\.exe$/i.test(target) && existsFn(target),
  );
  if (exeTarget) {
    return { command: exeTarget, args, shell: false };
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
  const direct = resolveWindowsShimDirectSpec(resolved, args, deps, platform);
  if (direct) return direct;
  return { command: resolved, args, shell: needsWindowsShimShell(resolved, platform) };
}

export function resolveCliBinary(
  binary: string,
  deps: ProbeDeps = {},
  platform: NodeJS.Platform = process.platform,
): string | null {
  return resolveCommandOnPath(binary, deps) ?? resolveUserLocalCliFallback(binary, deps, platform);
}

export function resolveClaudeCommand(deps: ProbeDeps = {}): string | null {
  return resolveCliBinary("claude", deps, process.platform);
}

export function probeClaude(deps: ProbeDeps = {}): ProbeResult {
  const command = resolveClaudeCommand(deps);
  if (!command) return { status: "unhealthy", lastError: "not_on_path" };
  const r = probeCommandVersion(command, [], deps);
  if (!r.ok) return { status: "unhealthy", lastError: r.error };
  return { status: "healthy", version: r.version };
}

const AGENT_SECRET_ENV_RE = /^(?:ALOOK_(?:MACHINE_KEY|ACCESS_CODE|PAGE_SERVICE_KEY|LOCAL_BRIDGE_TOKEN.*|PROXY_TOKEN|PROXY_CONFIG)|NPM_CONFIG_PACKAGE)$/i;
const OMITTED_SECRET_ENV_RE = /^(?:ALOOK_(?:MACHINE_KEY|ACCESS_CODE|PAGE_SERVICE_KEY|LOCAL_BRIDGE_TOKEN.*|PROXY_TOKEN.*|PROXY_CONFIG)|NPM_CONFIG_PACKAGE)$/i;
const PROBE_BLOCKED_ENV_RE = /^(?:ALOOK_.*|NPM_CONFIG_PACKAGE|NODE_OPTIONS|LD_PRELOAD|DYLD_INSERT_LIBRARIES)$/i;

export function scrubAgentSpawnEnv(env?: NodeJS.ProcessEnv, stripAllProxyTokens = !env): NodeJS.ProcessEnv {
  const source = env ?? process.env;
  const blocked = stripAllProxyTokens ? OMITTED_SECRET_ENV_RE : AGENT_SECRET_ENV_RE;
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !blocked.test(key)) next[key] = value;
  }
  return next;
}

export function scrubbedProbeEnv(
  overrides?: NodeJS.ProcessEnv,
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const merge = (input: NodeJS.ProcessEnv) => {
    for (const [key, value] of Object.entries(input)) {
      if (PROBE_BLOCKED_ENV_RE.test(key)) continue;
      const upper = key.toUpperCase();
      for (const existing of Object.keys(env)) if (existing.toUpperCase() === upper) delete env[existing];
      if (value !== undefined) env[key] = value;
    }
  };
  merge(source);
  for (const existing of Object.keys(env)) if (existing.toUpperCase() === "CI") delete env[existing];
  env.CI = "1";
  if (overrides) merge(overrides);
  return env;
}

export function probeCliRuntime(binary: string, deps: ProbeDeps = {}, override?: string): ProbeResult {
  const explicit = override?.trim();
  const command = explicit || resolveCommandOnPath(binary, deps) || resolveUserLocalCliFallback(binary, deps);
  if (!command) return { status: "unhealthy", lastError: "not_on_path" };
  const r = probeCommandVersion(command, [], deps);
  if (!r.ok) return { status: "unhealthy", lastError: r.error };
  return { status: "healthy", version: r.version };
}
