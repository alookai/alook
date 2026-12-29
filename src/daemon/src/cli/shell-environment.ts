import windowsShellEnvironment from "./windows-shell-environment.json";
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { userInfo } from "node:os";
import { readPathEnv, sanitizeChildEnv } from "@alook/shared/child-env";

const MARKER = "__ALOOK_ENV_V1__";
const MAX_BYTES = 1024 * 1024;
const BASE_KEYS = ["HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM", "ZDOTDIR", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "SSH_AUTH_SOCK", "SystemRoot", "WINDIR", "COMSPEC", "USERPROFILE", "USERNAME", "USERDOMAIN", "ALLUSERSPROFILE", "PUBLIC", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"];

export function shellEnvironmentCommand(env: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const baseline: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (BASE_KEYS.some((allowed) => allowed.toLowerCase() === key.toLowerCase())) baseline[key] = value;
  }
  if (platform === "win32") {
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
    baseline.Path = path.win32.join(root, "System32");
    const script = windowsShellEnvironment.join("; ");
    return { file: path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], env: baseline };
  }
  baseline.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
  const shell = env.SHELL || userInfo().shell || "/bin/sh";
  if (!path.isAbsolute(shell)) throw new Error("environment_unavailable");
  baseline.SHELL = shell;
  return { file: shell, args: ["-ic", `printf '${MARKER}\\000'; exec /usr/bin/env -0`], argv0: "-" + path.basename(shell), env: baseline };
}

export function parseShellEnvironment(stdout: Buffer, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const marker = Buffer.from(MARKER + (platform === "win32" ? "" : "\0"));
  const offset = stdout.lastIndexOf(marker);
  if (offset < 0) throw new Error("environment_unavailable");
  const data = stdout.subarray(offset + marker.length).toString("utf8");
  const entries: Array<[string, unknown]> = platform === "win32"
    ? Object.entries(JSON.parse(data))
    : data.split("\0").filter(Boolean).map((entry) => {
      const split = entry.indexOf("=");
      if (split <= 0) throw new Error("environment_unavailable");
      return [entry.slice(0, split), entry.slice(split + 1)];
    });
  const result: NodeJS.ProcessEnv = Object.create(null);
  for (const [key, value] of entries) {
    if (!key || /[=\0]/.test(key) || typeof value !== "string" || value.includes("\0")) throw new Error("environment_unavailable");
    result[platform === "win32" ? key.toUpperCase() : key] = value;
  }
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const pathValue = readPathEnv(result);
  if (
    !pathValue
    || !result[platform === "win32" ? "USERPROFILE" : "HOME"]
    || pathValue.split(pathApi.delimiter).some((entry) => !pathApi.isAbsolute(entry.replace(/^"(.*)"$/, "$1")))
  ) {
    throw new Error("environment_unavailable");
  }
  return result;
}

const TEARDOWN_GRACE_MS = 1_000;
const TASKKILL_TIMEOUT_MS = 2_000;

function resolveWindowsTaskkillExe(env: Readonly<NodeJS.ProcessEnv>): string {
  const root = readEnvCaseInsensitive(env, "SystemRoot") ?? "C:\\Windows";
  return path.win32.join(root, "System32", "taskkill.exe");
}

function spawnBoundedWindowsTaskkill(
  spawnKiller: typeof spawn,
  sourceEnv: Readonly<NodeJS.ProcessEnv>,
  pid: number,
  timeoutMs: number,
  fallbackKill: () => void,
): void {
  try {
    const killer = spawnKiller(resolveWindowsTaskkillExe(sourceEnv), ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
      env: sanitizeChildEnv(process.env),
    });
    const killerTimer = setTimeout(() => {
      try { killer.kill?.(); } catch {}
      fallbackKill();
    }, timeoutMs);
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
}

function isSafeAbsoluteWindowsPath(unquoted: string): boolean {
  if (!unquoted || unquoted.includes("\0") || /[\r\n]/.test(unquoted)) return false;
  if (unquoted.startsWith("\\\\") || unquoted.startsWith("//")) return false;
  return /^[A-Za-z]:[\\/]/.test(unquoted);
}

export async function readShellEnvironment(options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; timeoutMs?: number; teardownGraceMs?: number; taskkillTimeoutMs?: number; spawnProcess?: typeof spawn; spawnKiller?: typeof spawn } = {}): Promise<NodeJS.ProcessEnv> {
  const platform = options.platform ?? process.platform;
  const sourceEnv = options.env ?? process.env;
  const command = shellEnvironmentCommand(sourceEnv, platform);
  const spawnFn = options.spawnProcess ?? spawn;
  const spawnKiller = options.spawnKiller ?? spawn;
  const teardownGraceMs = Math.max(1, options.teardownGraceMs ?? TEARDOWN_GRACE_MS);
  const taskkillTimeoutMs = Math.max(1, options.taskkillTimeoutMs ?? TASKKILL_TIMEOUT_MS);
  return await new Promise((resolve, reject) => {
    const child: ChildProcess = spawnFn(command.file, command.args, { env: command.env, argv0: command.argv0, detached: platform !== "win32", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: "timeout" | "output_limit" | undefined;
    let settled = false;
    let teardownTimer: ReturnType<typeof setTimeout> | undefined;
    const settleReject = (cause: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (teardownTimer) clearTimeout(teardownTimer);
      reject(new Error("environment_unavailable", { cause }));
    };
    const settleResolve = (value: NodeJS.ProcessEnv): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (teardownTimer) clearTimeout(teardownTimer);
      resolve(value);
    };
    const fail = (cause: "timeout" | "output_limit"): void => {
      if (failure) return;
      failure = cause;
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
          spawnBoundedWindowsTaskkill(spawnKiller, sourceEnv, pid, taskkillTimeoutMs, fallbackKill);
        } else {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {}
          }
        }
      } else if (rootStillAlive) {
        fallbackKill();
      }
      teardownTimer = setTimeout(() => {
        fallbackKill();
        settleReject(cause);
      }, teardownGraceMs);
      teardownTimer.unref?.();
    };
    const timeout = setTimeout(() => fail("timeout"), options.timeoutMs ?? 5000);
    timeout.unref?.();
    child.stdout?.on("data", (data: Buffer) => {
      bytes += data.length;
      if (bytes > MAX_BYTES) fail("output_limit");
      else if (!failure) chunks.push(data);
    });
    child.once("error", () => settleReject(failure ?? "child_error"));
    child.once("close", (code) => {
      if (failure || code !== 0) { settleReject(failure ?? "exit"); return; }
      try { settleResolve(parseShellEnvironment(Buffer.concat(chunks), platform)); }
      catch { settleReject("parse"); }
    });
  });
}

function normalizePathEntryKey(entry: string, platform: NodeJS.Platform): string {
  const unquoted = entry.trim().replace(/^"(.*)"$/, "$1");
  if (platform !== "win32") {
    return unquoted.length > 1 ? unquoted.replace(/\/+$/, "") : unquoted;
  }
  const lowered = unquoted.replace(/\//g, "\\").toLowerCase();
  return /^[a-z]:\\+$/.test(lowered) ? lowered.slice(0, 3) : lowered.replace(/\\+$/, "");
}

function splitPathEntries(raw: string | undefined, delimiter: string): string[] {
  return raw ? raw.split(delimiter).map((part) => part.trim()).filter(Boolean) : [];
}

export function mergeFreshPathIntoEnv(
  targetEnv: NodeJS.ProcessEnv,
  freshEnv: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const delimiter = platform === "win32" ? path.win32.delimiter : path.posix.delimiter;
  const freshEntries = splitPathEntries(readPathEnv(freshEnv), delimiter);
  if (freshEntries.length === 0) return false;

  const existingEntries = splitPathEntries(readPathEnv(targetEnv), delimiter);
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const entry of existingEntries) {
    const key = normalizePathEntryKey(entry, platform);
    if (!key) continue;
    seen.add(key);
    merged.push(entry);
  }
  let added = 0;
  for (const entry of freshEntries) {
    const key = normalizePathEntryKey(entry, platform);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
    added += 1;
  }
  if (added === 0) return false;

  const matchingKeys = Object.keys(targetEnv).filter((key) => key.toUpperCase() === "PATH");
  const canonicalKey = matchingKeys.find((key) => (targetEnv[key]?.length ?? 0) > 0)
    ?? matchingKeys[0]
    ?? (platform === "win32" ? "Path" : "PATH");
  for (const key of matchingKeys) {
    delete targetEnv[key];
  }
  targetEnv[canonicalKey] = merged.join(delimiter);
  return true;
}

const WINDOWS_REG_PATH_TIMEOUT_MS = 2_000;
const WINDOWS_REG_MAX_ENTRIES = 256;
const WINDOWS_FNM_MAX_VERSIONS = 32;
const WINDOWS_REG_MACHINE_ENV_KEY = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment";
const WINDOWS_REG_USER_ENV_KEY = "HKCU\\Environment";

export interface WindowsToolDirsDeps {
  isDirectory?: (dirPath: string) => boolean;
  readDirEntries?: (dirPath: string) => string[];
}

function defaultIsDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function defaultReadDirEntries(dirPath: string): string[] {
  try {
    return fs.readdirSync(dirPath);
  } catch {
    return [];
  }
}

function parseSemverTuple(raw: string): [number, number, number] {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(raw.trim());
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : [-1, -1, -1];
}

function compareSemverDescending(a: string, b: string): number {
  const [a1, a2, a3] = parseSemverTuple(a);
  const [b1, b2, b3] = parseSemverTuple(b);
  return (b1 - a1) || (b2 - a2) || (b3 - a3) || b.localeCompare(a);
}

export function discoverWindowsToolPathDirs(
  env: Readonly<NodeJS.ProcessEnv>,
  deps: WindowsToolDirsDeps = {},
): string[] {
  const isDir = deps.isDirectory ?? defaultIsDirectory;
  const readDir = deps.readDirEntries ?? defaultReadDirEntries;
  const rawHome = readEnvCaseInsensitive(env, "USERPROFILE") ?? readEnvCaseInsensitive(env, "HOME");
  const home = rawHome && isSafeAbsoluteWindowsPath(rawHome) ? rawHome : undefined;
  const rawAppData = readEnvCaseInsensitive(env, "APPDATA");
  const appData = rawAppData && isSafeAbsoluteWindowsPath(rawAppData)
    ? rawAppData
    : (home ? path.win32.join(home, "AppData", "Roaming") : undefined);
  const rawLocalAppData = readEnvCaseInsensitive(env, "LOCALAPPDATA");
  const localAppData = rawLocalAppData && isSafeAbsoluteWindowsPath(rawLocalAppData)
    ? rawLocalAppData
    : (home ? path.win32.join(home, "AppData", "Local") : undefined);

  const candidates: string[] = [];
  const push = (candidate: string | undefined): void => {
    if (!candidate) return;
    const trimmed = candidate.trim();
    if (isSafeAbsoluteWindowsPath(trimmed)) candidates.push(trimmed);
  };
  const pushJoined = (base: string | undefined, ...segs: string[]): void => {
    if (!base) return;
    const trimmed = base.trim();
    if (isSafeAbsoluteWindowsPath(trimmed)) push(path.win32.join(trimmed, ...segs));
  };

  pushJoined(appData, "npm");
  push(readEnvCaseInsensitive(env, "PNPM_HOME"));
  pushJoined(localAppData, "pnpm");
  pushJoined(home, ".opencode", "bin");
  pushJoined(readEnvCaseInsensitive(env, "SCOOP"), "shims");
  pushJoined(home, "scoop", "shims");
  pushJoined(readEnvCaseInsensitive(env, "BUN_INSTALL"), "bin");
  pushJoined(home, ".bun", "bin");
  pushJoined(readEnvCaseInsensitive(env, "VOLTA_HOME"), "bin");
  pushJoined(home, ".volta", "bin");
  push(readEnvCaseInsensitive(env, "NVM_SYMLINK"));
  push(readEnvCaseInsensitive(env, "FNM_MULTISHELL_PATH"));

  const fnmRoots = new Set<string>();
  for (const root of [
    readEnvCaseInsensitive(env, "FNM_DIR"),
    appData ? path.win32.join(appData, "fnm") : undefined,
    localAppData ? path.win32.join(localAppData, "fnm") : undefined,
  ]) {
    if (root && isSafeAbsoluteWindowsPath(root.trim())) fnmRoots.add(root.trim());
  }
  for (const fnmRoot of fnmRoots) {
    push(path.win32.join(fnmRoot, "aliases", "default"));
    const versionsDir = path.win32.join(fnmRoot, "node-versions");
    const versionNames = readDir(versionsDir)
      .filter((entry) => entry && !/[\\/\0\r\n]/.test(entry) && entry !== "." && entry !== "..")
      .sort(compareSemverDescending)
      .slice(0, WINDOWS_FNM_MAX_VERSIONS);
    for (const version of versionNames) {
      push(path.win32.join(versionsDir, version, "installation"));
    }
  }

  pushJoined(home, ".local", "bin");
  pushJoined(readEnvCaseInsensitive(env, "CARGO_HOME"), "bin");
  pushJoined(home, ".cargo", "bin");
  pushJoined(localAppData, "Microsoft", "WinGet", "Links");
  pushJoined(localAppData, "cursor-agent");

  const seen = new Set<string>();
  const discovered: string[] = [];
  for (const dir of candidates) {
    const key = normalizePathEntryKey(dir, "win32");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (!isDir(dir)) continue;
    discovered.push(dir);
    if (discovered.length >= WINDOWS_REG_MAX_ENTRIES) break;
  }
  return discovered;
}

export function mergeWindowsToolPathDirs(
  targetEnv: NodeJS.ProcessEnv,
  options: { extraTargetEnv?: NodeJS.ProcessEnv; deps?: WindowsToolDirsDeps } = {},
): boolean {
  const dirs = discoverWindowsToolPathDirs(targetEnv, options.deps);
  if (dirs.length === 0) return false;
  const freshEnv: NodeJS.ProcessEnv = { Path: dirs.join(path.win32.delimiter) };
  const mergedPrimary = mergeFreshPathIntoEnv(targetEnv, freshEnv, "win32");
  const mergedExtra = options.extraTargetEnv
    ? mergeFreshPathIntoEnv(options.extraTargetEnv, freshEnv, "win32")
    : false;
  return mergedPrimary || mergedExtra;
}

function appendWindowsToolDirsToPathValue(
  rawPath: string,
  env: Readonly<NodeJS.ProcessEnv>,
  deps?: WindowsToolDirsDeps,
): string {
  const toolDirs = discoverWindowsToolPathDirs(env, deps);
  if (toolDirs.length === 0) return rawPath;
  const tempEnv: NodeJS.ProcessEnv = { Path: rawPath };
  mergeFreshPathIntoEnv(tempEnv, { Path: toolDirs.join(path.win32.delimiter) }, "win32");
  const combined = splitPathEntries(readPathEnv(tempEnv), path.win32.delimiter);
  return combined.slice(0, WINDOWS_REG_MAX_ENTRIES).join(path.win32.delimiter);
}

function readEnvCaseInsensitive(env: Readonly<NodeJS.ProcessEnv>, name: string): string | undefined {
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value !== undefined && value.length > 0) return value;
  }
  return undefined;
}

function expandWindowsEnvVars(raw: string, env: Readonly<NodeJS.ProcessEnv>): string {
  return raw.replace(/%([A-Za-z0-9_()]+)%/g, (full, name: string) => {
    const resolved = readEnvCaseInsensitive(env, name);
    return resolved !== undefined ? resolved : full;
  });
}

function parseWindowsRegPathOutput(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(line);
    if (match?.[1]) {
      const value = match[1].trim();
      if (value) return value;
    }
  }
  return null;
}

function queryWindowsRegistryKeyPath(
  regExe: string,
  registryKey: string,
  options: { env: NodeJS.ProcessEnv; sourceEnv: Readonly<NodeJS.ProcessEnv>; timeoutMs: number; teardownGraceMs: number; taskkillTimeoutMs: number; spawnProcess: typeof spawn; spawnKiller: typeof spawn },
): Promise<{ ok: true; value: string } | { ok: false }> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = options.spawnProcess(regExe, ["query", registryKey, "/v", "Path"], {
        env: options.env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolve({ ok: false });
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failed = false;
    let settled = false;
    let teardownTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: { ok: true; value: string } | { ok: false }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (teardownTimer) clearTimeout(teardownTimer);
      resolve(result);
    };
    const fail = (): void => {
      if (failed) return;
      failed = true;
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      try { child.stdin?.destroy(); } catch {}
      const fallbackKill = (): void => {
        if ((child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null) return;
        try { child.kill(); } catch {}
      };
      const rootStillAlive = (child.exitCode ?? null) === null && (child.signalCode ?? null) === null;
      if (rootStillAlive && Number.isSafeInteger(child.pid) && (child.pid ?? 0) > 1) {
        spawnBoundedWindowsTaskkill(options.spawnKiller, options.sourceEnv, child.pid!, options.taskkillTimeoutMs, fallbackKill);
      } else if (rootStillAlive) {
        fallbackKill();
      }
      teardownTimer = setTimeout(() => {
        fallbackKill();
        finish({ ok: false });
      }, options.teardownGraceMs);
      teardownTimer.unref?.();
    };
    const timeout = setTimeout(fail, Math.max(1, options.timeoutMs));
    timeout.unref?.();
    child.stdout?.on("data", (data: Buffer) => {
      bytes += data.length;
      if (bytes > MAX_BYTES) fail();
      else if (!failed) chunks.push(data);
    });
    child.once("error", () => finish({ ok: false }));
    child.once("close", (code) => {
      if (failed || code !== 0) {
        finish({ ok: false });
        return;
      }
      let decoded: string;
      try {
        decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      } catch {
        finish({ ok: false });
        return;
      }
      if (decoded.includes("\uFFFD")) {
        finish({ ok: false });
        return;
      }
      const parsed = parseWindowsRegPathOutput(decoded);
      finish(parsed ? { ok: true, value: parsed } : { ok: false });
    });
  });
}

export async function readWindowsRegistryPath(options: {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  teardownGraceMs?: number;
  taskkillTimeoutMs?: number;
  spawnProcess?: typeof spawn;
  spawnKiller?: typeof spawn;
} = {}): Promise<string | null> {
  const sourceEnv = options.env ?? process.env;
  const root = readEnvCaseInsensitive(sourceEnv, "SystemRoot") ?? "C:\\Windows";
  const regExe = path.win32.join(root, "System32", "reg.exe");
  const childEnv: NodeJS.ProcessEnv = {
    ...sanitizeChildEnv(sourceEnv),
    SystemRoot: root,
    Path: path.win32.join(root, "System32"),
  };
  const timeoutMs = options.timeoutMs ?? WINDOWS_REG_PATH_TIMEOUT_MS;
  const teardownGraceMs = Math.max(1, options.teardownGraceMs ?? TEARDOWN_GRACE_MS);
  const taskkillTimeoutMs = Math.max(1, options.taskkillTimeoutMs ?? TASKKILL_TIMEOUT_MS);
  const spawnProcess = options.spawnProcess ?? spawn;
  const spawnKiller = options.spawnKiller ?? spawn;

  const [machineRes, userRes] = await Promise.all([
    queryWindowsRegistryKeyPath(regExe, WINDOWS_REG_MACHINE_ENV_KEY, { env: childEnv, sourceEnv, timeoutMs, teardownGraceMs, taskkillTimeoutMs, spawnProcess, spawnKiller }),
    queryWindowsRegistryKeyPath(regExe, WINDOWS_REG_USER_ENV_KEY, { env: childEnv, sourceEnv, timeoutMs, teardownGraceMs, taskkillTimeoutMs, spawnProcess, spawnKiller }),
  ]);

  // Fail closed to PowerShell fallback on ANY partial hive failure so neither
  // machine nor user PATH entries can ever be silently dropped.
  if (!machineRes.ok || !userRes.ok) return null;

  const seen = new Set<string>();
  const sanitized: string[] = [];
  for (const segment of [machineRes.value, userRes.value]) {
    const expanded = expandWindowsEnvVars(segment, sourceEnv);
    // Fall back to PowerShell if any %VAR% remains unexpanded (e.g. registry-only env var).
    if (/%[^%\r\n]+%/.test(expanded)) return null;
    for (const rawEntry of expanded.split(path.win32.delimiter)) {
      const trimmed = rawEntry.trim();
      if (!trimmed || trimmed.includes("\0") || /[\r\n]/.test(trimmed)) continue;
      const unquoted = trimmed.replace(/^"(.*)"$/, "$1").trim();
      if (!isSafeAbsoluteWindowsPath(unquoted)) continue;
      const key = normalizePathEntryKey(trimmed, "win32");
      if (!key || seen.has(key)) continue;
      seen.add(key);
      sanitized.push(trimmed);
      if (sanitized.length >= WINDOWS_REG_MAX_ENTRIES) break;
    }
    if (sanitized.length >= WINDOWS_REG_MAX_ENTRIES) break;
  }

  return sanitized.length > 0 ? sanitized.join(path.win32.delimiter) : null;
}

export async function readFreshPathEnvironment(options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  forceShellEnvironment?: boolean;
  readEnvironment?: typeof readShellEnvironment;
  readWindowsPath?: typeof readWindowsRegistryPath;
  windowsToolDirsDeps?: WindowsToolDirsDeps;
  onSource?: (source: "reg" | "powershell") => void;
} = {}): Promise<NodeJS.ProcessEnv> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 5_000;
  if (
    platform === "win32"
    && !options.forceShellEnvironment
    && (options.readWindowsPath !== undefined || options.readEnvironment === undefined)
  ) {
    const readRegPath = options.readWindowsPath ?? readWindowsRegistryPath;
    try {
      const regPath = await readRegPath({
        env,
        timeoutMs: Math.min(timeoutMs, WINDOWS_REG_PATH_TIMEOUT_MS),
      });
      if (regPath) {
        options.onSource?.("reg");
        return { PATH: appendWindowsToolDirsToPathValue(regPath, env, options.windowsToolDirsDeps) };
      }
    } catch {
      // Fall through to PowerShell shell environment capture on error.
    }
  }
  const readEnv = options.readEnvironment ?? readShellEnvironment;
  const fresh = await readEnv({ env, platform, timeoutMs });
  if (platform === "win32") {
    options.onSource?.("powershell");
    const freshPath = readPathEnv(fresh);
    if (freshPath) {
      const next = { ...fresh };
      for (const key of Object.keys(next)) {
        if (key.toUpperCase() === "PATH") delete next[key];
      }
      next.PATH = appendWindowsToolDirsToPathValue(freshPath, { ...env, ...fresh }, options.windowsToolDirsDeps);
      return next;
    }
  }
  return fresh;
}

interface RefreshPathFromShellOptions {
  targetEnv?: NodeJS.ProcessEnv;
  extraTargetEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  forceShellEnvironment?: boolean;
  readEnvironment?: typeof readShellEnvironment;
  readWindowsPath?: typeof readWindowsRegistryPath;
  windowsToolDirsDeps?: WindowsToolDirsDeps;
}

export async function refreshProcessPathFromShell(
  options: RefreshPathFromShellOptions = {},
): Promise<boolean> {
  const targetEnv = options.targetEnv ?? process.env;
  const platform = options.platform ?? process.platform;
  try {
    const freshEnv = await readFreshPathEnvironment({
      env: targetEnv,
      platform,
      timeoutMs: options.timeoutMs ?? 5_000,
      forceShellEnvironment: options.forceShellEnvironment,
      readEnvironment: options.readEnvironment,
      readWindowsPath: options.readWindowsPath,
      windowsToolDirsDeps: options.windowsToolDirsDeps,
    });
    const mergedPrimary = mergeFreshPathIntoEnv(targetEnv, freshEnv, platform);
    const mergedExtra = options.extraTargetEnv
      ? mergeFreshPathIntoEnv(options.extraTargetEnv, freshEnv, platform)
      : false;
    return mergedPrimary || mergedExtra;
  } catch {
    return false;
  }
}
