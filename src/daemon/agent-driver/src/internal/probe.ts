
import { execFileSync, spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { homedir } from "os";
import type { ProbeResult } from "./adapter.js";
import { scrubDriverErrorMessage } from "./errors.js";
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
const PROBE_STDERR_MAX_BYTES = 4_096;
const RECOVERABLE_SHIM_DIRECT_ERRORS = new Set(["UNKNOWN", "ENOEXEC", "EINVAL", "ENOENT"]);

function probeTimeoutMs(platform: NodeJS.Platform = process.platform): number {
  return platform === "win32" ? WINDOWS_PROBE_TIMEOUT_MS : POSIX_PROBE_TIMEOUT_MS;
}

export interface ProbeDeps {
  homeDir?: string;
  which?: (cmd: string) => string | null;
  env?: NodeJS.ProcessEnv;
  baseEnv?: NodeJS.ProcessEnv;
  existsSync?: (filePath: string) => boolean;
  readFileSync?: (filePath: string, encoding: "utf8") => string;
  timeoutMs?: number;
  teardownGraceMs?: number;
  taskkillTimeoutMs?: number;
  spawnProcess?: typeof spawn;
  spawnKiller?: typeof spawn;
}

const WINDOWS_RUNNABLE_EXT_RE = /\.(exe|com|cmd|bat)$/i;
const WINDOWS_PATHEXT_EXACT_RE = /^\.(?:exe|com|cmd|bat)$/i;
const DEFAULT_WINDOWS_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"] as const;
const PROBE_TEARDOWN_GRACE_MS = 1_000;
const PROBE_TASKKILL_TIMEOUT_MS = 2_000;

function isRegularFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function joinWindowsDir(dir: string, entry: string): string {
  return /^[A-Za-z]:|\\/.test(dir) ? path.win32.join(dir, entry) : path.posix.join(dir, entry);
}

function isSafeWindowsPathDir(dir: string): boolean {
  if (!dir || dir.includes("\0") || /[\r\n]/.test(dir)) return false;
  if (dir.startsWith("\\\\") || dir.startsWith("//")) return false;
  if (/^[A-Za-z]:[\\/]/.test(dir)) return true;
  if (process.platform !== "win32" && /^\/(?!\/)/.test(dir) && !dir.includes("\\")) return true;
  return false;
}

function resolveWindowsTaskkillExe(env: Readonly<NodeJS.ProcessEnv>): string {
  const root = lookupEnvCaseInsensitive(env, "SystemRoot").value ?? "C:\\Windows";
  return path.win32.join(root, "System32", "taskkill.exe");
}

function parseWindowsPathext(pathextValue: string | undefined): string[] {
  if (!pathextValue) return [...DEFAULT_WINDOWS_PATHEXT];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of pathextValue.split(";")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const normalized = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    if (!WINDOWS_PATHEXT_EXACT_RE.test(normalized)) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out.length > 0 ? out : [...DEFAULT_WINDOWS_PATHEXT];
}

function lookupEnvCaseInsensitive(
  env: NodeJS.ProcessEnv | undefined,
  name: string,
): { found: boolean; value: string | undefined } {
  if (!env) return { found: false, value: undefined };
  const upper = name.toUpperCase();
  let found = false;
  let fallback: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper) {
      found = true;
      if (value !== undefined && value.length > 0) return { found: true, value };
      fallback = value;
    }
  }
  return { found, value: fallback };
}

export function scanWindowsPath(
  command: string,
  pathValue: string | undefined,
  pathextValue?: string,
  deps: Pick<ProbeDeps, "existsSync"> = {},
): string | null {
  if (!pathValue || !command || /[\\/]/.test(command)) return null;
  const check = deps.existsSync ?? isRegularFile;
  const hasExplicitRunnableExt = WINDOWS_RUNNABLE_EXT_RE.test(command);
  const extensions = parseWindowsPathext(pathextValue);
  for (const rawDir of pathValue.split(";")) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1").trim();
    if (!isSafeWindowsPathDir(dir)) continue;
    if (hasExplicitRunnableExt) {
      const direct = joinWindowsDir(dir, command);
      if (check(direct)) return direct;
    }
    for (const ext of extensions) {
      const lowerExt = ext.toLowerCase();
      const lowerCandidate = joinWindowsDir(dir, `${command}${lowerExt}`);
      if (check(lowerCandidate)) return lowerCandidate;
      if (ext !== lowerExt) {
        const exactCandidate = joinWindowsDir(dir, `${command}${ext}`);
        if (check(exactCandidate)) return exactCandidate;
      }
    }
  }
  return null;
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
  if (!command) return null;
  if (command.includes("/")) return isRunnablePosixFile(command) ? command : null;
  if (!pathValue) return null;
  for (const rawDir of pathValue.split(":")) {
    const dir = rawDir.trim();
    if (!dir) continue;
    const candidate = path.posix.join(dir, command);
    if (isRunnablePosixFile(candidate)) return candidate;
  }
  return null;
}

function setEnvCaseInsensitive(
  env: NodeJS.ProcessEnv,
  keyByUpper: Map<string, string>,
  key: string,
  value: string | undefined,
): void {
  const upper = key.toUpperCase();
  const prev = keyByUpper.get(upper);
  if (prev !== undefined) delete env[prev];
  if (value !== undefined) {
    env[key] = value;
    keyByUpper.set(upper, key);
  } else {
    keyByUpper.delete(upper);
  }
}

function mergeProbePathOverrides(
  overrides?: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  let merged: NodeJS.ProcessEnv;
  if (platform === "win32") {
    merged = {};
    const keyByUpper = new Map<string, string>();
    for (const [key, value] of Object.entries(baseEnv)) {
      setEnvCaseInsensitive(merged, keyByUpper, key, value);
    }
    if (overrides) {
      for (const [key, value] of Object.entries(overrides)) {
        setEnvCaseInsensitive(merged, keyByUpper, key, value);
      }
    }
  } else {
    merged = { ...baseEnv, ...overrides };
  }
  const withFallback = appendFallbackPathDir(merged, path.dirname(process.execPath), platform);
  const pathKey = platform === "win32"
    ? (Object.keys(withFallback).find((k) => k.toUpperCase() === "PATH") ?? "PATH")
    : "PATH";
  return { ...overrides, ...(withFallback[pathKey] !== undefined ? { [pathKey]: withFallback[pathKey] } : {}) };
}

export function resolveCommandOnPath(command: string, deps: ProbeDeps = {}): string | null {
  if (deps.which) return deps.which(command);
  try {
    if (process.platform === "win32") {
      const envPath = lookupEnvCaseInsensitive(deps.env, "PATH");
      const pathValue = envPath.found ? envPath.value : lookupEnvCaseInsensitive(process.env, "PATH").value;
      const envPathext = lookupEnvCaseInsensitive(deps.env, "PATHEXT");
      const pathextValue = envPathext.found ? envPathext.value : lookupEnvCaseInsensitive(process.env, "PATHEXT").value;
      return scanWindowsPath(command, pathValue, pathextValue, deps);
    }
    const pathValue = deps.env && Object.prototype.hasOwnProperty.call(deps.env, "PATH")
      ? deps.env.PATH
      : process.env.PATH;
    return scanPosixPath(command, pathValue);
  } catch {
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
  | { ok: false; error: string; detail?: string };

export type CommandOutputProbeResult =
  | { ok: true; output: string }
  | { ok: false; error: string; detail?: string };

type ProbeSpawnMode = "direct" | "shim_direct" | "shell";

function targetExtToken(command: string): string {
  const match = /\.(exe|com|cmd|bat)$/i.exec(command.trim().replace(/^"(.*)"$/, "$1"));
  return match ? match[1]!.toLowerCase() : "bin";
}

function formatSpawnErrorDiagnostic(
  err: NodeJS.ErrnoException | undefined,
  meta: { command: string; mode: ProbeSpawnMode; defaultError: string },
): { error: string; detail?: string; rawCode?: string } {
  const rawCode = err?.code ? String(err.code) : undefined;
  const ext = targetExtToken(meta.command);
  if (!rawCode || rawCode === "UNKNOWN") {
    const rawSyscall = typeof err?.syscall === "string" ? err.syscall.replace(/[^A-Za-z0-9_]/g, "") : "";
    const syscall = rawSyscall || "spawn";
    const errnoPart = typeof err?.errno === "number" && Number.isSafeInteger(err.errno) ? String(err.errno) : null;
    const parts = [rawCode ?? meta.defaultError, syscall, ...(errnoPart ? [errnoPart] : []), ext, meta.mode];
    const error = parts.join("_").slice(0, 100);
    const errLabel = rawCode ?? meta.defaultError;
    const errnoText = errnoPart ? ` errno ${errnoPart}` : "";
    const detail = scrubDriverErrorMessage(`${syscall} ${errLabel}${errnoText} ext .${ext} mode ${meta.mode}`);
    return { error, detail, rawCode };
  }
  return { error: rawCode, rawCode };
}

function extractScrubbedStderrDetail(stderrChunks: readonly Buffer[]): string | undefined {
  if (stderrChunks.length === 0) return undefined;
  const text = Buffer.concat(stderrChunks).toString("utf8");
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!firstLine) return undefined;
  const scrubbed = scrubDriverErrorMessage(firstLine, "");
  return scrubbed || undefined;
}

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
  return needsWindowsShimShell(command, platform) && /[\s(),;=]/.test(command) ? `"${command}"` : command;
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

type AttemptResult =
  | { ok: true; output: string }
  | { ok: false; error: string; detail?: string; spawnErrorCode?: string; isSpawnError?: boolean };

function runSingleProbeAttempt(options: {
  executable: string;
  args: string[];
  shell: boolean;
  mode: ProbeSpawnMode;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  timeoutMs: number;
  teardownGraceMs: number;
  taskkillTimeoutMs: number;
  defaultError: string;
  spawnFn: typeof spawn;
  spawnKiller: typeof spawn;
}): Promise<AttemptResult> {
  const {
    executable, args, shell, mode, env, platform,
    timeoutMs, teardownGraceMs, taskkillTimeoutMs, defaultError, spawnFn, spawnKiller,
  } = options;

  return new Promise<AttemptResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawnFn(executable, args, {
        env,
        shell,
        detached: platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const diag = formatSpawnErrorDiagnostic(err as NodeJS.ErrnoException, {
        command: executable,
        mode,
        defaultError,
      });
      resolve({
        ok: false,
        error: diag.error,
        ...(diag.detail ? { detail: diag.detail } : {}),
        spawnErrorCode: diag.rawCode,
        isSpawnError: true,
      });
      return;
    }
    if (!child || typeof child.once !== "function") {
      resolve({ ok: false, error: defaultError });
      return;
    }

    const chunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let bytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let failureCode: string | null = null;
    let teardownTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: AttemptResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (teardownTimer) clearTimeout(teardownTimer);
      resolve(result);
    };

    const terminateTree = (code: string): void => {
      if (failureCode) return;
      failureCode = code;
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      try { child.stdin?.destroy(); } catch {}
      const fallbackKill = (): void => {
        if ((child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null) return;
        try { child.kill(); } catch {}
      };
      const rootStillAlive = (child.exitCode ?? null) === null && (child.signalCode ?? null) === null;
      if (rootStillAlive && Number.isSafeInteger(child.pid) && (child.pid ?? 0) > 1) {
        const pid = child.pid!;
        if (platform === "win32") {
          try {
            const killer = spawnKiller(resolveWindowsTaskkillExe(env), ["/pid", String(pid), "/T", "/F"], {
              windowsHide: true,
              stdio: "ignore",
              env: scrubbedProbeEnv(),
            });
            const killerTimer = setTimeout(() => {
              try { killer.kill?.(); } catch {}
              fallbackKill();
            }, taskkillTimeoutMs);
            killerTimer.unref?.();
            killer.on?.("error", () => {
              clearTimeout(killerTimer);
              fallbackKill();
            });
            killer.once?.("exit", (exitCode) => {
              clearTimeout(killerTimer);
              if (exitCode !== 0) fallbackKill();
            });
          } catch {
            fallbackKill();
          }
        } else {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            try { child.kill("SIGKILL"); } catch {}
          }
        }
      } else if (rootStillAlive) {
        try { child.kill("SIGKILL"); } catch {}
      }
      teardownTimer = setTimeout(() => {
        fallbackKill();
        finish({ ok: false, error: code });
      }, teardownGraceMs);
      teardownTimer.unref?.();
    };

    const timer = setTimeout(() => terminateTree("ETIMEDOUT"), Math.max(1, timeoutMs));
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (failureCode) return;
      bytes += chunk.length;
      if (bytes > PROBE_OUTPUT_MAX_BYTES) terminateTree("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
      else chunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (failureCode || stderrBytes >= PROBE_STDERR_MAX_BYTES) return;
      const remaining = PROBE_STDERR_MAX_BYTES - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrBytes += slice.length;
      stderrChunks.push(slice);
    });

    child.once("error", (err: NodeJS.ErrnoException) => {
      if (failureCode) {
        finish({ ok: false, error: failureCode });
        return;
      }
      const diag = formatSpawnErrorDiagnostic(err, { command: executable, mode, defaultError });
      finish({
        ok: false,
        error: diag.error,
        ...(diag.detail ? { detail: diag.detail } : {}),
        spawnErrorCode: diag.rawCode,
        isSpawnError: true,
      });
    });

    child.once("close", (code, signal) => {
      if (failureCode) {
        finish({ ok: false, error: failureCode });
        return;
      }
      if (code !== 0) {
        const detail = extractScrubbedStderrDetail(stderrChunks);
        finish({ ok: false, error: String(code ?? signal ?? defaultError), ...(detail ? { detail } : {}) });
        return;
      }
      finish({ ok: true, output: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

async function runAsyncProbeCommand(
  command: string,
  args: string[],
  options: {
    deps?: ProbeDeps;
    platform: NodeJS.Platform;
    defaultError: string;
  },
): Promise<CommandOutputProbeResult> {
  const { deps = {}, platform, defaultError } = options;
  const direct = resolveWindowsShimDirectSpec(command, args, deps, platform);
  const effectiveCommand = direct ? direct.command : command;
  const effectiveArgs = direct ? direct.args : args;
  const shell = direct ? false : needsWindowsShimShell(effectiveCommand, platform);
  if (shell) {
    try {
      assertSafeWindowsShellArgs(effectiveCommand, effectiveArgs);
    } catch (err) {
      const code = (err as { code?: string } | undefined)?.code ?? "unsafe_windows_shell_args";
      return { ok: false, error: String(code) };
    }
  }
  const envSource = deps.baseEnv ?? process.env;
  const env = scrubbedProbeEnv(mergeProbePathOverrides(deps.env, platform, envSource), envSource);
  const timeoutMs = deps.timeoutMs ?? probeTimeoutMs(platform);
  const teardownGraceMs = Math.max(1, deps.teardownGraceMs ?? PROBE_TEARDOWN_GRACE_MS);
  const taskkillTimeoutMs = Math.max(1, deps.taskkillTimeoutMs ?? PROBE_TASKKILL_TIMEOUT_MS);
  const executable = direct ? effectiveCommand : quoteWindowsShimCommand(effectiveCommand, platform);
  const spawnFn = deps.spawnProcess ?? spawn;
  const spawnKiller = deps.spawnKiller ?? spawn;
  const startedAt = Date.now();

  const first = await runSingleProbeAttempt({
    executable,
    args: effectiveArgs,
    shell,
    mode: direct ? "shim_direct" : shell ? "shell" : "direct",
    env,
    platform,
    timeoutMs,
    teardownGraceMs,
    taskkillTimeoutMs,
    defaultError,
    spawnFn,
    spawnKiller,
  });

  if (
    !first.ok
    && direct !== null
    && first.isSpawnError
    && (!first.spawnErrorCode || RECOVERABLE_SHIM_DIRECT_ERRORS.has(first.spawnErrorCode))
    && needsWindowsShimShell(command, platform)
  ) {
    try {
      assertSafeWindowsShellArgs(command, args);
    } catch (err) {
      const code = (err as { code?: string } | undefined)?.code ?? "unsafe_windows_shell_args";
      return { ok: false, error: String(code) };
    }
    const remainingTimeoutMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
    const retry = await runSingleProbeAttempt({
      executable: quoteWindowsShimCommand(command, platform),
      args,
      shell: true,
      mode: "shell",
      env,
      platform,
      timeoutMs: remainingTimeoutMs,
      teardownGraceMs,
      taskkillTimeoutMs,
      defaultError,
      spawnFn,
      spawnKiller,
    });
    return retry.ok
      ? { ok: true, output: retry.output }
      : { ok: false, error: retry.error, ...(retry.detail ? { detail: retry.detail } : {}) };
  }

  return first.ok
    ? { ok: true, output: first.output }
    : { ok: false, error: first.error, ...(first.detail ? { detail: first.detail } : {}) };
}

export async function probeCommandVersionAsync(
  command: string,
  args: string[] = [],
  deps: ProbeDeps = {},
  platform: NodeJS.Platform = process.platform,
): Promise<VersionProbeResult> {
  const result = await runAsyncProbeCommand(command, [...args, "--version"], {
    deps,
    platform,
    defaultError: "version_probe_failed",
  });
  if (!result.ok) return result;
  const line = result.output.split("\n")[0]?.trim();
  if (!line) return { ok: false, error: "empty_version_output" };
  if (!looksLikeVersion(line)) return { ok: false, error: "invalid_version_output" };
  return { ok: true, version: line };
}

export async function probeCommandOutputAsync(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  deps: ProbeDeps = {},
): Promise<CommandOutputProbeResult> {
  return runAsyncProbeCommand(command, args, {
    deps,
    platform,
    defaultError: "command_probe_failed",
  });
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

export function readEnvValueCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value?.trim()) return value.trim();
  }
  return undefined;
}

const WINDOWS_FALLBACK_BINARIES = new Set(["claude", "codex", "opencode", "cursor-agent", "grok", "devin", "agy"]);

function windowsCommonCliFallbackCandidates(
  binary: string,
  env: NodeJS.ProcessEnv,
  home: string,
  joinForBase: (base: string, ...segs: string[]) => string,
): string[] {
  const localAppData = readEnvValueCaseInsensitive(env, "LOCALAPPDATA") || joinForBase(home, "AppData", "Local");
  const appData = readEnvValueCaseInsensitive(env, "APPDATA") || joinForBase(home, "AppData", "Roaming");
  const pnpmHome = readEnvValueCaseInsensitive(env, "PNPM_HOME");
  const bunInstall = readEnvValueCaseInsensitive(env, "BUN_INSTALL");
  const scoop = readEnvValueCaseInsensitive(env, "SCOOP");
  const voltaHome = readEnvValueCaseInsensitive(env, "VOLTA_HOME");
  const cargoHome = readEnvValueCaseInsensitive(env, "CARGO_HOME");
  const dirs = [
    joinForBase(appData, "npm"),
    ...(pnpmHome ? [pnpmHome] : []),
    joinForBase(localAppData, "pnpm"),
    ...(bunInstall ? [joinForBase(bunInstall, "bin")] : []),
    joinForBase(home, ".bun", "bin"),
    ...(scoop ? [joinForBase(scoop, "shims")] : []),
    joinForBase(home, "scoop", "shims"),
    ...(voltaHome ? [joinForBase(voltaHome, "bin")] : []),
    joinForBase(home, ".volta", "bin"),
    joinForBase(home, ".local", "bin"),
  ];
  const exeOnlyDirs = [
    joinForBase(localAppData, "Microsoft", "WinGet", "Links"),
    ...(cargoHome ? [joinForBase(cargoHome, "bin")] : []),
    joinForBase(home, ".cargo", "bin"),
  ];
  const out: string[] = [];
  for (const dir of dirs) {
    out.push(joinForBase(dir, `${binary}.exe`), joinForBase(dir, `${binary}.cmd`));
  }
  for (const dir of exeOnlyDirs) {
    out.push(joinForBase(dir, `${binary}.exe`));
  }
  return out;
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
    if (!WINDOWS_FALLBACK_BINARIES.has(binary)) return null;
    const localAppData = readEnvValueCaseInsensitive(env, "LOCALAPPDATA") || joinForBase(home, "AppData", "Local");
    const appData = readEnvValueCaseInsensitive(env, "APPDATA") || joinForBase(home, "AppData", "Roaming");
    const nativePrefix = binary === "claude"
      ? [joinForBase(home, ".local", "bin", "claude.exe")]
      : binary === "opencode"
        ? [joinForBase(home, ".opencode", "bin", "opencode.exe"), joinForBase(home, ".opencode", "bin", "opencode.cmd")]
        : binary === "cursor-agent"
          ? [
              joinForBase(localAppData, "cursor-agent", "cursor-agent.exe"),
              joinForBase(localAppData, "cursor-agent", "cursor-agent.cmd"),
            ]
          : binary === "devin"
            ? [joinForBase(localAppData, "devin", "cli", "devin.exe")]
            : binary === "agy"
              ? [
                  joinForBase(localAppData, "agy", "bin", "agy.exe"),
                  joinForBase(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
                  joinForBase(localAppData, "Programs", "Antigravity", "bin", "agy.cmd"),
                  joinForBase(home, ".local", "bin", "agy.exe"),
                  joinForBase(appData, "npm", "agy.cmd"),
                  joinForBase(appData, "npm", "agy.exe"),
                ]
              : [];
    const commonCandidates = windowsCommonCliFallbackCandidates(binary, env, home, joinForBase);
    return firstExistingPath([...nativePrefix, ...commonCandidates], existsFn);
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

export const SAFE_MODEL_ARG_RE = /^[A-Za-z0-9@][A-Za-z0-9._:/@+=,#\-[\]]{0,127}$/;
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

function isNonNodeWrapperCmd(content: string, targets: readonly string[]): boolean {
  if (/\bELECTRON_RUN_AS_NODE\b/i.test(content)) return true;
  const hasJs = targets.some((t) => /\.(?:c?js|mjs)$/i.test(t));
  const hasNonNodeExe = targets.some((t) => /\.exe$/i.test(t) && !/(?:^|[\\/])node\.exe$/i.test(t));
  return hasJs && hasNonNodeExe;
}

function resolveWindowsShimDirectSpec(
  shimPath: string,
  args: string[],
  deps: ProbeDeps,
  platform: NodeJS.Platform,
): SpawnSpec | null {
  if (!needsWindowsShimShell(shimPath, platform)) return null;
  const existsFn = deps.existsSync ?? fs.existsSync;
  const readFn = deps.readFileSync ?? ((p: string, enc: "utf8") => fs.readFileSync(p, enc));
  let content = "";
  try {
    content = readFn(shimPath, "utf8").slice(0, 4_096);
  } catch {
    return null;
  }
  const targets = extractWindowsShimTargets(shimPath, () => content);
  if (isNonNodeWrapperCmd(content, targets)) return null;
  const jsTarget = targets.find(
    (target) => /\.(?:c?js|mjs)$/i.test(target) && /(?:^|\\)node_modules\\/i.test(target) && existsFn(target),
  );
  if (jsTarget) {
    const siblingNode = path.win32.join(path.win32.dirname(shimPath), "node.exe");
    const pathNode = resolveCommandOnPath("node", deps);
    // Reject non-.exe PATH shims (e.g. Volta/fnm node.cmd or node.bat) for direct shell:false spawn.
    const safePathNode = pathNode && /\.exe$/i.test(pathNode) ? pathNode : null;
    const nodeCmd = existsFn(siblingNode) ? siblingNode : (safePathNode ?? process.execPath);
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

const AGENT_SECRET_ENV_RE = /^(?:ALOOK_(?:MACHINE_KEY|ACCESS_CODE|PAGE_SERVICE_KEY|LOCAL_BRIDGE_TOKEN.*|PROXY_TOKEN|PROXY_CONFIG)|NPM_CONFIG_PACKAGE)$/i;
const OMITTED_SECRET_ENV_RE = /^(?:ALOOK_(?:MACHINE_KEY|ACCESS_CODE|PAGE_SERVICE_KEY|LOCAL_BRIDGE_TOKEN.*|PROXY_TOKEN.*|PROXY_CONFIG)|NPM_CONFIG_PACKAGE)$/i;
const PROBE_BLOCKED_ENV_RE = /^(?:ALOOK_.*|NPM_CONFIG_PACKAGE|NODE_OPTIONS|LD_.*|DYLD_.*)$/i;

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
  const keyByUpper = new Map<string, string>();
  const merge = (input: NodeJS.ProcessEnv) => {
    for (const [key, value] of Object.entries(input)) {
      if (PROBE_BLOCKED_ENV_RE.test(key)) continue;
      setEnvCaseInsensitive(env, keyByUpper, key, value);
    }
  };
  merge(source);
  setEnvCaseInsensitive(env, keyByUpper, "CI", "1");
  if (overrides) merge(overrides);
  return env;
}

export function probeCliRuntime(
  binary: string,
  deps: ProbeDeps = {},
  override?: string,
  platform: NodeJS.Platform = process.platform,
): ProbeResult {
  const explicit = override?.trim();
  const command = explicit || resolveCommandOnPath(binary, deps) || resolveUserLocalCliFallback(binary, deps, platform);
  if (!command) return { status: "unhealthy", lastError: "not_on_path" };
  const r = probeCommandVersion(command, [], deps, platform);
  if (!r.ok) return { status: "unhealthy", lastError: r.error, ...(r.detail ? { lastErrorDetail: r.detail } : {}) };
  return { status: "healthy", version: r.version };
}

export async function probeCliRuntimeAsync(
  binary: string,
  deps: ProbeDeps = {},
  override?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<ProbeResult> {
  const explicit = override?.trim();
  const command = explicit || resolveCommandOnPath(binary, deps) || resolveUserLocalCliFallback(binary, deps, platform);
  if (!command) return { status: "unhealthy", lastError: "not_on_path" };
  const r = await probeCommandVersionAsync(command, [], deps, platform);
  if (!r.ok) return { status: "unhealthy", lastError: r.error, ...(r.detail ? { lastErrorDetail: r.detail } : {}) };
  return { status: "healthy", version: r.version };
}
