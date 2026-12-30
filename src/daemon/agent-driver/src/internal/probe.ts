
import { execFileSync, spawn, type ChildProcess } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { homedir } from "os";
import type { ProbeResult } from "./adapter.js";
import { scrubDriverErrorMessage } from "./errors.js";
import { appendFallbackPathDir } from "./spawn-env.js";
import { readEnvCaseInsensitive } from "./utils.js";

export { readEnvCaseInsensitive as readEnvValueCaseInsensitive };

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

function joinWindowsPath(base: string, ...segs: string[]): string {
  return /^[A-Za-z]:|\\/.test(base) ? path.win32.join(base, ...segs) : path.posix.join(base, ...segs);
}

function isSafeWindowsPathDir(dir: string): boolean {
  if (!dir || dir.includes("\0") || /[\r\n]/.test(dir)) return false;
  if (dir.startsWith("\\\\") || dir.startsWith("//")) return false;
  if (/^[A-Za-z]:[\\/]/.test(dir)) return true;
  if (process.platform !== "win32" && /^\/(?!\/)/.test(dir) && !dir.includes("\\")) return true;
  return false;
}

function resolveWindowsTaskkillExe(env: Readonly<NodeJS.ProcessEnv>): string {
  const root = readEnvCaseInsensitive(env, "SystemRoot") ?? "C:\\Windows";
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
      const direct = joinWindowsPath(dir, command);
      if (check(direct)) return direct;
    }
    for (const ext of extensions) {
      const lowerExt = ext.toLowerCase();
      const lowerCandidate = joinWindowsPath(dir, `${command}${lowerExt}`);
      if (check(lowerCandidate)) return lowerCandidate;
      if (ext !== lowerExt) {
        const exactCandidate = joinWindowsPath(dir, `${command}${ext}`);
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

// Invariant: `--version` must emit a digit-dotted token so interactive install
// shims that exit 0 without a version string are never accepted as healthy.
function looksLikeVersion(line: string): boolean {
  return /\d+\.\d+/.test(line);
}

function parseVersionOutput(output: string): VersionProbeResult {
  const line = output.split("\n")[0]?.trim();
  if (!line) return { ok: false, error: "empty_version_output" };
  if (!looksLikeVersion(line)) return { ok: false, error: "invalid_version_output" };
  return { ok: true, version: line };
}

// Windows cannot exec `.cmd`/`.bat` shims directly via CreateProcess; shared
// by spawn resolution and health probes so both agree on shell usage.
function needsWindowsShimShell(command: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" && /\.(cmd|bat)$/i.test(command);
}

export function quoteWindowsShimCommand(command: string, platform: NodeJS.Platform = process.platform): string {
  return needsWindowsShimShell(command, platform) && /[\s(),;=]/.test(command) ? `"${command}"` : command;
}

function execSyncProbe(
  command: string,
  args: string[],
  options: {
    envOverrides?: NodeJS.ProcessEnv;
    platform: NodeJS.Platform;
    defaultError: string;
    maxBuffer?: number;
    stdio?: ["pipe", "pipe", "ignore"];
  },
): CommandOutputProbeResult {
  const { envOverrides, platform, defaultError, maxBuffer, stdio } = options;
  try {
    const shell = needsWindowsShimShell(command, platform);
    if (shell) assertSafeWindowsShellArgs(command, args);
    const output = execFileSync(quoteWindowsShimCommand(command, platform), args, {
      encoding: "utf8",
      timeout: probeTimeoutMs(platform),
      ...(maxBuffer !== undefined ? { maxBuffer } : {}),
      shell,
      ...(stdio ? { stdio } : {}),
      input: "",
      windowsHide: true,
      env: scrubbedProbeEnv(mergeProbePathOverrides(envOverrides, platform)),
    });
    return { ok: true, output };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code ?? defaultError;
    return { ok: false, error: String(code) };
  }
}

export function probeCommandVersion(
  command: string,
  args: string[] = [],
  deps: ProbeDeps = {},
  platform: NodeJS.Platform = process.platform,
): VersionProbeResult {
  const result = execSyncProbe(command, [...args, "--version"], {
    envOverrides: deps.env,
    platform,
    defaultError: "version_probe_failed",
  });
  return result.ok ? parseVersionOutput(result.output) : result;
}

export function probeCommandOutput(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): CommandOutputProbeResult {
  return execSyncProbe(command, args, {
    platform,
    defaultError: "command_probe_failed",
    maxBuffer: PROBE_OUTPUT_MAX_BYTES,
    stdio: ["pipe", "pipe", "ignore"],
  });
}

export interface BoundedChildOutputOptions {
  platform: NodeJS.Platform;
  sourceEnv: Readonly<NodeJS.ProcessEnv>;
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes?: number;
  teardownGraceMs?: number;
  taskkillTimeoutMs?: number;
  spawnKiller?: typeof spawn;
}

export type BoundedChildOutputResult =
  | { ok: true; stdout: Buffer; stderr: Buffer[] }
  | {
      ok: false;
      reason: "timeout" | "max_buffer" | "error" | "exit";
      code: number | null;
      signal: NodeJS.Signals | null;
      error?: NodeJS.ErrnoException;
      stderr: Buffer[];
    };

export function collectBoundedChildOutput(
  child: ChildProcess,
  options: BoundedChildOutputOptions,
): Promise<BoundedChildOutputResult> {
  const { platform, sourceEnv, maxStdoutBytes } = options;
  const maxStderrBytes = options.maxStderrBytes ?? 0;
  const timeoutMs = Math.max(1, options.timeoutMs);
  const teardownGraceMs = Math.max(1, options.teardownGraceMs ?? PROBE_TEARDOWN_GRACE_MS);
  const taskkillTimeoutMs = Math.max(1, options.taskkillTimeoutMs ?? PROBE_TASKKILL_TIMEOUT_MS);
  const spawnKiller = options.spawnKiller ?? spawn;

  return new Promise<BoundedChildOutputResult>((resolve) => {
    const chunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let bytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let failureReason: "timeout" | "max_buffer" | null = null;
    let teardownTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: BoundedChildOutputResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (teardownTimer) clearTimeout(teardownTimer);
      resolve(result);
    };
    const fail = (
      reason: "timeout" | "max_buffer" | "error" | "exit",
      code: number | null = null,
      signal: NodeJS.Signals | null = null,
      error?: NodeJS.ErrnoException,
    ): void => finish({
      ok: false,
      reason,
      code,
      signal,
      ...(error ? { error } : {}),
      stderr: stderrChunks,
    });

    const terminateTree = (reason: "timeout" | "max_buffer"): void => {
      if (failureReason) return;
      failureReason = reason;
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
            const killer = spawnKiller(resolveWindowsTaskkillExe(sourceEnv), ["/pid", String(pid), "/T", "/F"], {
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
        fallbackKill();
      }
      teardownTimer = setTimeout(() => {
        fallbackKill();
        fail(reason);
      }, teardownGraceMs);
      teardownTimer.unref?.();
    };

    const timer = setTimeout(() => terminateTree("timeout"), timeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (failureReason) return;
      bytes += chunk.length;
      if (bytes > maxStdoutBytes) terminateTree("max_buffer");
      else chunks.push(chunk);
    });

    if (maxStderrBytes > 0) {
      child.stderr?.on("data", (chunk: Buffer) => {
        if (failureReason || stderrBytes >= maxStderrBytes) return;
        const remaining = maxStderrBytes - stderrBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrBytes += slice.length;
        stderrChunks.push(slice);
      });
    }

    child.once("error", (err: NodeJS.ErrnoException) => {
      if (failureReason) fail(failureReason);
      else fail("error", null, null, err);
    });

    child.once("close", (code, signal) => {
      if (failureReason) fail(failureReason, code, signal);
      else if (code !== 0) fail("exit", code, signal);
      else finish({ ok: true, stdout: Buffer.concat(chunks), stderr: stderrChunks });
    });
  });
}

type AttemptResult =
  | { ok: true; output: string }
  | { ok: false; error: string; detail?: string; spawnErrorCode?: string; isSpawnError?: boolean };

async function runSingleProbeAttempt(options: {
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
  const spawnErrorResult = (err: NodeJS.ErrnoException | undefined): AttemptResult => {
    const diag = formatSpawnErrorDiagnostic(err, { command: executable, mode, defaultError });
    return {
      ok: false,
      error: diag.error,
      ...(diag.detail ? { detail: diag.detail } : {}),
      spawnErrorCode: diag.rawCode,
      isSpawnError: true,
    };
  };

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
    return spawnErrorResult(err as NodeJS.ErrnoException);
  }
  if (!child || typeof child.once !== "function") {
    return { ok: false, error: defaultError };
  }

  const res = await collectBoundedChildOutput(child, {
    platform,
    sourceEnv: env,
    timeoutMs,
    maxStdoutBytes: PROBE_OUTPUT_MAX_BYTES,
    maxStderrBytes: PROBE_STDERR_MAX_BYTES,
    teardownGraceMs,
    taskkillTimeoutMs,
    spawnKiller,
  });
  if (res.ok) return { ok: true, output: res.stdout.toString("utf8") };
  if (res.reason === "timeout") return { ok: false, error: "ETIMEDOUT" };
  if (res.reason === "max_buffer") return { ok: false, error: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" };
  if (res.reason === "error") return spawnErrorResult(res.error);
  const detail = extractScrubbedStderrDetail(res.stderr);
  return {
    ok: false,
    error: String(res.code ?? res.signal ?? defaultError),
    ...(detail ? { detail } : {}),
  };
}

function validateWindowsShellArgs(command: string, args: readonly string[]): CommandOutputProbeResult | null {
  try {
    assertSafeWindowsShellArgs(command, args);
    return null;
  } catch (err) {
    const code = (err as { code?: string } | undefined)?.code ?? "unsafe_windows_shell_args";
    return { ok: false, error: String(code) };
  }
}

function toCommandOutputResult(result: AttemptResult): CommandOutputProbeResult {
  return result.ok
    ? { ok: true, output: result.output }
    : { ok: false, error: result.error, ...(result.detail ? { detail: result.detail } : {}) };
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
    const unsafe = validateWindowsShellArgs(effectiveCommand, effectiveArgs);
    if (unsafe) return unsafe;
  }
  const envSource = deps.baseEnv ?? process.env;
  const env = scrubbedProbeEnv(mergeProbePathOverrides(deps.env, platform, envSource), envSource);
  const timeoutMs = deps.timeoutMs ?? probeTimeoutMs(platform);
  const shared = {
    env,
    platform,
    teardownGraceMs: Math.max(1, deps.teardownGraceMs ?? PROBE_TEARDOWN_GRACE_MS),
    taskkillTimeoutMs: Math.max(1, deps.taskkillTimeoutMs ?? PROBE_TASKKILL_TIMEOUT_MS),
    defaultError,
    spawnFn: deps.spawnProcess ?? spawn,
    spawnKiller: deps.spawnKiller ?? spawn,
  };
  const startedAt = Date.now();

  const first = await runSingleProbeAttempt({
    ...shared,
    executable: direct ? effectiveCommand : quoteWindowsShimCommand(effectiveCommand, platform),
    args: effectiveArgs,
    shell,
    mode: direct ? "shim_direct" : shell ? "shell" : "direct",
    timeoutMs,
  });

  if (
    !first.ok
    && direct !== null
    && first.isSpawnError
    && (!first.spawnErrorCode || RECOVERABLE_SHIM_DIRECT_ERRORS.has(first.spawnErrorCode))
    && needsWindowsShimShell(command, platform)
  ) {
    const unsafe = validateWindowsShellArgs(command, args);
    if (unsafe) return unsafe;
    const retry = await runSingleProbeAttempt({
      ...shared,
      executable: quoteWindowsShimCommand(command, platform),
      args,
      shell: true,
      mode: "shell",
      timeoutMs: Math.max(1, timeoutMs - (Date.now() - startedAt)),
    });
    return toCommandOutputResult(retry);
  }

  return toCommandOutputResult(first);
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
  return result.ok ? parseVersionOutput(result.output) : result;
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

interface SpawnSpec {
  command: string;
  args: string[];
  shell: boolean;
}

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

const WINDOWS_FALLBACK_BINARIES = new Set(["claude", "codex", "opencode", "cursor-agent", "grok", "devin", "agy"]);

function windowsCommonCliFallbackCandidates(
  binary: string,
  env: NodeJS.ProcessEnv,
  home: string,
  appData: string,
  localAppData: string,
): string[] {
  const envDir = (name: string, ...segs: string[]): string[] => {
    const val = readEnvCaseInsensitive(env, name);
    return val ? [segs.length ? joinWindowsPath(val, ...segs) : val] : [];
  };
  const dirs = [
    joinWindowsPath(appData, "npm"),
    ...envDir("PNPM_HOME"),
    joinWindowsPath(localAppData, "pnpm"),
    ...envDir("BUN_INSTALL", "bin"),
    joinWindowsPath(home, ".bun", "bin"),
    ...envDir("SCOOP", "shims"),
    joinWindowsPath(home, "scoop", "shims"),
    ...envDir("VOLTA_HOME", "bin"),
    joinWindowsPath(home, ".volta", "bin"),
    joinWindowsPath(home, ".local", "bin"),
  ];
  const exeOnlyDirs = [
    joinWindowsPath(localAppData, "Microsoft", "WinGet", "Links"),
    ...envDir("CARGO_HOME", "bin"),
    joinWindowsPath(home, ".cargo", "bin"),
  ];
  return [
    ...dirs.flatMap((dir) => [joinWindowsPath(dir, `${binary}.exe`), joinWindowsPath(dir, `${binary}.cmd`)]),
    ...exeOnlyDirs.map((dir) => joinWindowsPath(dir, `${binary}.exe`)),
  ];
}

export function resolveUserLocalCliFallback(
  binary: string,
  deps: ProbeDeps = {},
  platform: NodeJS.Platform = process.platform,
): string | null {
  const env = deps.env ?? process.env;
  const home = deps.homeDir
    || (platform === "win32"
      ? readEnvCaseInsensitive(env, "USERPROFILE") || readEnvCaseInsensitive(env, "HOME")
      : env.HOME)
    || homedir();
  const existsFn = deps.existsSync ?? fs.existsSync;
  if (platform === "win32") {
    if (!WINDOWS_FALLBACK_BINARIES.has(binary)) return null;
    const localAppData = readEnvCaseInsensitive(env, "LOCALAPPDATA") || joinWindowsPath(home, "AppData", "Local");
    const appData = readEnvCaseInsensitive(env, "APPDATA") || joinWindowsPath(home, "AppData", "Roaming");
    const nativePrefixes: Record<string, string[]> = {
      claude: [joinWindowsPath(home, ".local", "bin", "claude.exe")],
      opencode: [
        joinWindowsPath(home, ".opencode", "bin", "opencode.exe"),
        joinWindowsPath(home, ".opencode", "bin", "opencode.cmd"),
      ],
      "cursor-agent": [
        joinWindowsPath(localAppData, "cursor-agent", "cursor-agent.exe"),
        joinWindowsPath(localAppData, "cursor-agent", "cursor-agent.cmd"),
      ],
      devin: [joinWindowsPath(localAppData, "devin", "cli", "devin.exe")],
      agy: [
        joinWindowsPath(localAppData, "agy", "bin", "agy.exe"),
        joinWindowsPath(localAppData, "Programs", "Antigravity", "bin", "agy.exe"),
        joinWindowsPath(localAppData, "Programs", "Antigravity", "bin", "agy.cmd"),
        joinWindowsPath(home, ".local", "bin", "agy.exe"),
        joinWindowsPath(appData, "npm", "agy.cmd"),
        joinWindowsPath(appData, "npm", "agy.exe"),
      ],
    };
    const common = windowsCommonCliFallbackCandidates(binary, env, home, appData, localAppData);
    return firstExistingPath([...(nativePrefixes[binary] ?? []), ...common], existsFn);
  }
  const posixCandidates: Record<string, string[]> = {
    claude: [
      joinWindowsPath(home, ".local", "bin", "claude"),
      joinWindowsPath(home, ".claude", "local", "claude"),
    ],
    opencode: [
      joinWindowsPath(home, ".opencode", "bin", "opencode"),
      joinWindowsPath(home, ".local", "bin", "opencode"),
    ],
    "cursor-agent": [joinWindowsPath(home, ".local", "bin", "cursor-agent")],
    agy: [joinWindowsPath(home, ".local", "bin", "agy")],
    devin: [joinWindowsPath(home, ".local", "bin", "devin")],
  };
  const found = firstExistingPath(posixCandidates[binary] ?? [], deps.existsSync ?? isRunnablePosixFile);
  if (found) return found;
  if (binary === "claude" && platform === "darwin") {
    const appRel = "Applications/Claude Code URL Handler.app/Contents/MacOS/claude";
    return firstExistingPath([path.join(deps.homeDir || process.env.HOME || ".", appRel), `/${appRel}`], existsFn);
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

function toProbeResult(result: VersionProbeResult): ProbeResult {
  if (!result.ok) {
    return {
      status: "unhealthy",
      lastError: result.error,
      ...(result.detail ? { lastErrorDetail: result.detail } : {}),
    };
  }
  return { status: "healthy", version: result.version };
}

export function probeCliRuntime(
  binary: string,
  deps: ProbeDeps = {},
  override?: string,
  platform: NodeJS.Platform = process.platform,
): ProbeResult {
  const command = override?.trim() || resolveCliBinary(binary, deps, platform);
  if (!command) return { status: "unhealthy", lastError: "not_on_path" };
  return toProbeResult(probeCommandVersion(command, [], deps, platform));
}

export async function probeCliRuntimeAsync(
  binary: string,
  deps: ProbeDeps = {},
  override?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<ProbeResult> {
  const command = override?.trim() || resolveCliBinary(binary, deps, platform);
  if (!command) return { status: "unhealthy", lastError: "not_on_path" };
  return toProbeResult(await probeCommandVersionAsync(command, [], deps, platform));
}
