import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import * as path from "node:path";
import type { BackendCapabilities, BackendProbe, BuiltinBackendId } from "@alook/agent-driver";
import { BUILTIN_BACKEND_IDS, getBuiltinBackendCapabilities } from "@alook/agent-driver";
import { detectRuntimeInstallProvenance } from "@alook/agent-driver/host";
import type { HostReadyRuntime } from "@alook/shared/community-cli-contract";
import type { Logger } from "../logger.js";

export const DEFAULT_PIGGYBACK_MACHINE_COOLDOWN_MS = 5 * 60_000;
export const DEFAULT_PIGGYBACK_LAUNCH_COOLDOWN_MS = 60_000;
export const DEFAULT_PIGGYBACK_RECONNECT_COOLDOWN_MS = 10_000;

const RUNTIME_VERSION_MAX = 64;
const ASYNC_PROBE_TIMEOUT_MS = 5_000;
const ASYNC_PROBE_MAX_BUFFER = 128 * 1024;
const MAX_SHIM_BYTES = 4_096;
const DEFAULT_WIN_PATHEXT = [".exe", ".cmd", ".bat", ".com"] as const;

const BINARY_CANDIDATES_BY_RUNTIME: Partial<Readonly<Record<BuiltinBackendId, readonly string[]>>> = {
  claude: ["claude"],
  "codex-cli": ["codex"],
  opencode: ["opencode"],
  pi: ["pi"],
  agy: ["agy"],
  cursor: ["cursor-agent"],
  grok: ["grok"],
};

/**
 * Only these error codes prove an executable is definitively missing or non-executable
 * (aligned with `AgentRouter`'s `DEFINITIVE_EXECUTABLE_FAILURES`). Transient errors like
 * `ETXTBSY`, `EBUSY`, timeouts, or `version_probe_failed` MUST NOT downgrade a healthy
 * runtime or commit a binary fingerprint.
 */
const DEFINITIVE_UNHEALTHY_CODES: ReadonlySet<string> = new Set([
  "not_found",
  "not_on_path",
  "not_installed",
  "sdk_not_installed",
  "unsupported_opencode_cli_version",
  "ENOENT",
  "EACCES",
  "ENOEXEC",
  "EPERM",
]);

const MISSING_BINARY_ERROR_CODES: ReadonlySet<string> = new Set([
  "not_found",
  "not_on_path",
  "not_installed",
  "sdk_not_installed",
  "ENOENT",
]);

/** Runtimes whose startup health gate requires full ACP / adapter compatibility beyond `--version`. */
const ACP_GATED_RUNTIMES: ReadonlySet<BuiltinBackendId> = new Set([
  "agy",
  "grok",
]);

function clampVersion(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= RUNTIME_VERSION_MAX ? trimmed : trimmed.slice(0, RUNTIME_VERSION_MAX);
}

function isBuiltinRuntimeId(value: string): value is BuiltinBackendId {
  return (BUILTIN_BACKEND_IDS as readonly string[]).includes(value);
}

function normalizeRuntimeId(value: string): BuiltinBackendId | null {
  const canonical = value === "codex" ? "codex-cli" : value;
  return isBuiltinRuntimeId(canonical) ? canonical : null;
}

function safeHomeDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, explicit?: string): string {
  if (explicit) return explicit;
  const fromEnv = platform === "win32" ? env.USERPROFILE || env.HOME : env.HOME;
  if (fromEnv) return fromEnv;
  try {
    return homedir();
  } catch {
    return "";
  }
}

export interface BinaryFingerprintFs {
  readonly accessSync?: (filePath: string, mode?: number) => void;
  readonly existsSync?: (filePath: string) => boolean;
  readonly realpathSync?: (filePath: string) => string;
  readonly readFileSync?: (filePath: string, encoding: "utf8") => string;
  readonly statSync?: (filePath: string) => { isFile(): boolean; mtimeMs: number; size: number };
}

function isRunnableCandidate(
  candidate: string,
  platform: NodeJS.Platform,
  fsApi: BinaryFingerprintFs,
): boolean {
  const existsSyncFn = fsApi.existsSync ?? ((p) => fs.existsSync(p));
  const statSyncFn = fsApi.statSync ?? ((p) => fs.statSync(p));
  const accessSyncFn = fsApi.accessSync ?? ((p, m) => fs.accessSync(p, m));
  try {
    if (!existsSyncFn(candidate)) return false;
    if (!statSyncFn(candidate).isFile()) return false;
    if (platform !== "win32") {
      accessSyncFn(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function resolveUserLocalFallbackNoSubprocess(
  runtimeId: BuiltinBackendId,
  platform: NodeJS.Platform,
  home: string,
  env: NodeJS.ProcessEnv,
  fsApi: BinaryFingerprintFs,
): string | null {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const ext = platform === "win32" ? ".exe" : "";
  const candidates: string[] = [];

  if (runtimeId === "claude") {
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
  } else if (runtimeId === "opencode") {
    if (home) {
      candidates.push(pathApi.join(home, ".opencode", "bin", `opencode${ext}`));
      candidates.push(pathApi.join(home, ".local", "bin", `opencode${ext}`));
    }
  } else if (runtimeId === "codex-cli") {
    if (home) {
      candidates.push(pathApi.join(home, ".local", "bin", `codex${ext}`));
    }
  } else if (runtimeId === "cursor") {
    if (home) {
      candidates.push(pathApi.join(home, ".local", "bin", `cursor-agent${ext}`));
    }
  } else if (runtimeId === "agy") {
    if (platform === "win32") {
      const localAppData =
        Object.entries(env).find(([k]) => k.toLowerCase() === "localappdata")?.[1]?.trim()
        || (home ? path.win32.join(home, "AppData", "Local") : "");
      if (localAppData) {
        candidates.push(path.win32.join(localAppData, "agy", "bin", "agy.exe"));
      }
    } else if (home) {
      candidates.push(pathApi.join(home, ".local", "bin", "agy"));
    }
  }

  for (const candidate of candidates) {
    if (isRunnableCandidate(candidate, platform, fsApi)) return candidate;
  }
  return null;
}

/**
 * Pure-JS executable lookup across PATH + user-local fallback directories.
 * Zero subprocess spawns (`which`/`where` are never invoked).
 */
export function resolveRuntimeBinaryNoSubprocess(
  runtimeId: BuiltinBackendId,
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    fs?: BinaryFingerprintFs;
  } = {},
): string | null {
  const names = BINARY_CANDIDATES_BY_RUNTIME[runtimeId];
  if (!names || names.length === 0) return null;

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = safeHomeDir(platform, env, options.homeDir);
  const fsApi = options.fs ?? {};
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  const rawPath = platform === "win32"
    ? Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1]
    : env.PATH;
  const dirs = rawPath
    ? rawPath.split(platform === "win32" ? ";" : ":").map((d) => d.trim()).filter(Boolean)
    : [];

  let winExts: readonly string[] = [""];
  if (platform === "win32") {
    const rawPathext = Object.entries(env).find(([k]) => k.toLowerCase() === "pathext")?.[1];
    const parsed = rawPathext
      ? rawPathext
          .split(";")
          .map((ext) => ext.trim().toLowerCase())
          .filter((ext) => ext.startsWith("."))
      : [];
    winExts = parsed.length > 0 ? parsed : DEFAULT_WIN_PATHEXT;
  }

  for (const name of names) {
    for (const dir of dirs) {
      for (const ext of winExts) {
        const candidate = pathApi.join(dir, `${name}${ext}`);
        if (isRunnableCandidate(candidate, platform, fsApi)) {
          return candidate;
        }
      }
    }
  }

  return resolveUserLocalFallbackNoSubprocess(runtimeId, platform, home, env, fsApi);
}

/**
 * Parse a Windows `.cmd`/`.bat` npm or pnpm shim once to locate its referenced
 * `node_modules/...` target script. Cached alongside `execPath` so hot-path
 * session launches only call `statSync` (zero file reads).
 */
function parseWindowsShimTargetPath(
  execPath: string | null,
  platform: NodeJS.Platform,
  fsApi: BinaryFingerprintFs,
): string | null {
  if (!execPath || platform !== "win32" || !/\.(cmd|bat)$/i.test(execPath)) return null;
  const readFileSyncFn = fsApi.readFileSync ?? ((p, enc) => fs.readFileSync(p, enc));
  const existsSyncFn = fsApi.existsSync ?? ((p) => fs.existsSync(p));
  const shimDir = path.win32.dirname(execPath);
  try {
    const content = readFileSyncFn(execPath, "utf8").slice(0, MAX_SHIM_BYTES);
    const relMatches = content.match(/(?:global[\\/][^"'\s\r\n]+?[\\/])?node_modules[\\/][^"'\s\r\n]+/gi) ?? [];
    for (const rel of relMatches) {
      const resolved = path.win32.resolve(shimDir, rel);
      try {
        if (existsSyncFn(resolved)) return resolved;
      } catch {
        // continue checking other matches
      }
    }
  } catch {
    // unreadable shim falls back to shim-only stat
  }
  return null;
}

function readPiPackageJsonVersion(
  pkgPath: string,
  existsSyncFn: (p: string) => boolean,
  readFileSyncFn: (p: string, enc: "utf8") => string,
): string | null {
  try {
    if (!existsSyncFn(pkgPath)) return null;
    const parsed = JSON.parse(readFileSyncFn(pkgPath, "utf8")) as { name?: unknown; version?: unknown };
    if (parsed.name === "@earendil-works/pi-coding-agent" && typeof parsed.version === "string") {
      return clampVersion(parsed.version) ?? null;
    }
  } catch {
    // ignore unreadable or invalid JSON
  }
  return null;
}

function readPiSdkVersionFromExecutable(
  execPath: string | null,
  shimTargetPath: string | null,
  platform: NodeJS.Platform,
  fsApi: BinaryFingerprintFs,
): string | null {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const realpathSyncFn = fsApi.realpathSync ?? ((p) => fs.realpathSync(p));
  const existsSyncFn = fsApi.existsSync ?? ((p) => fs.existsSync(p));
  const readFileSyncFn = fsApi.readFileSync ?? ((p, enc) => fs.readFileSync(p, enc));

  let start = shimTargetPath ?? execPath;
  if (start) {
    try {
      start = realpathSyncFn(start);
    } catch {
      // keep start path
    }

    let dir = pathApi.dirname(start);
    for (let i = 0; i < 8; i += 1) {
      const direct = readPiPackageJsonVersion(pathApi.join(dir, "package.json"), existsSyncFn, readFileSyncFn);
      if (direct) return direct;

      const sibling = readPiPackageJsonVersion(
        pathApi.join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "package.json"),
        existsSyncFn,
        readFileSyncFn,
      );
      if (sibling) return sibling;

      const parent = pathApi.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  // Fallback to in-process Node module resolution (matching PiDriver.probe), reading fresh from disk.
  try {
    const req = createRequire(import.meta.url);
    const resolvedPkg = req.resolve("@earendil-works/pi-coding-agent/package.json");
    return readPiPackageJsonVersion(resolvedPkg, existsSyncFn, readFileSyncFn);
  } catch {
    return null;
  }
}

function looksLikeVersion(line: string): boolean {
  return /\d+\.\d+/.test(line);
}

function extractVersionLine(stdout: string, stderr: string): string | null {
  for (const text of [stdout, stderr]) {
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line && looksLikeVersion(line)) {
        return clampVersion(line) ?? null;
      }
    }
  }
  return null;
}

function isCompatibleOpenCodeVersion(version: string): boolean {
  const match = /^(?:opencode\s+)?v?(\d+)\.\d+\.\d+(?:[-+][\w.-]+)?$/i.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  return major === 1 || major === 2;
}

/**
 * Truly non-blocking async `--version` + pure-JS provenance probe for live daemon
 * piggyback refreshes. Never invokes `execFileSync` or `which`/`where`.
 */
export async function probeRuntimeLightweightAsync(
  runtimeId: BuiltinBackendId,
  options: {
    execPath: string | null;
    shimTargetPath: string | null;
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    homeDir?: string;
    stopSignal?: AbortSignal;
    fs?: BinaryFingerprintFs;
  },
): Promise<BackendProbe<BackendCapabilities>> {
  const capabilities = getBuiltinBackendCapabilities(runtimeId);
  const platform = options.platform ?? process.platform;
  const baseEnv = options.env ?? process.env;
  const home = safeHomeDir(platform, baseEnv, options.homeDir);
  const provenanceDeps = {
    platform,
    env: baseEnv,
    homeDir: home || undefined,
    ...(options.fs?.realpathSync ? { realpathSync: options.fs.realpathSync } : {}),
    ...(options.fs?.existsSync ? { existsSync: options.fs.existsSync } : {}),
    ...(options.fs?.readFileSync ? { readFileSync: options.fs.readFileSync } : {}),
    ...(options.fs?.statSync ? { statSync: options.fs.statSync } : {}),
  };

  // `pi` runs via the in-process `@earendil-works/pi-coding-agent` SDK (startup `PiDriver.probe`
  // reads `package.json`, never spawns `pi --version`). Verify its package.json purely via fs
  // even when no `pi` executable is on PATH.
  if (runtimeId === "pi") {
    const piVersion = readPiSdkVersionFromExecutable(options.execPath, options.shimTargetPath, platform, options.fs ?? {});
    if (!piVersion) {
      return {
        status: "unhealthy",
        error: {
          category: "runtime_unavailable",
          code: "sdk_not_installed",
          message: "Backend pi SDK package not found",
          retryable: true,
        },
        capabilities,
      };
    }
    const provenance = detectRuntimeInstallProvenance(runtimeId, options.execPath, provenanceDeps);
    return {
      status: "healthy",
      version: piVersion,
      capabilities,
      installMethod: provenance.installMethod,
      updateCapability: provenance.updateCapability,
    };
  }

  if (!options.execPath) {
    const provenance = detectRuntimeInstallProvenance(runtimeId, null, provenanceDeps);
    return {
      status: "unhealthy",
      error: {
        category: "runtime_unavailable",
        code: "not_found",
        message: `Backend ${runtimeId} is unavailable`,
        retryable: true,
      },
      capabilities,
      ...(provenance.installMethod === "app_managed"
        ? { installMethod: provenance.installMethod, updateCapability: provenance.updateCapability }
        : {}),
    };
  }

  const execPath = options.execPath;
  const provenance = detectRuntimeInstallProvenance(runtimeId, execPath, provenanceDeps);

  const isWinCmdShim = platform === "win32" && /\.(cmd|bat)$/i.test(execPath);
  const spawnEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    CI: "1",
    ...(runtimeId === "agy" ? { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } : {}),
  };

  let file = execPath;
  let args: string[] = ["--version"];
  if (isWinCmdShim) {
    const shimTarget = options.shimTargetPath;
    if (shimTarget && /\.(?:c?js|mjs)$/i.test(shimTarget)) {
      file = process.execPath;
      args = [shimTarget, "--version"];
    } else {
      const comspec = Object.entries(baseEnv).find(([k]) => k.toLowerCase() === "comspec")?.[1] || "cmd.exe";
      file = comspec;
      args = ["/d", "/c", execPath, "--version"];
    }
  }

  const output = await new Promise<{ ok: true; stdout: string; stderr: string } | { ok: false; code: string }>((resolve) => {
    const child = execFile(
      file,
      args,
      {
        env: spawnEnv,
        timeout: ASYNC_PROBE_TIMEOUT_MS,
        maxBuffer: ASYNC_PROBE_MAX_BUFFER,
        windowsHide: true,
        signal: options.stopSignal,
      },
      (error, stdout, stderr) => {
        if (error) {
          const err = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
          if (err.killed || err.signal) {
            resolve({ ok: false, code: "probe_timeout" });
            return;
          }
          resolve({ ok: false, code: typeof err.code === "string" ? err.code : "version_probe_failed" });
          return;
        }
        resolve({ ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
    child.stdin?.end();
  });

  if (!output.ok) {
    return {
      status: "unhealthy",
      error: {
        category: "runtime_unavailable",
        code: output.code,
        message: `Backend ${runtimeId} version probe failed`,
        retryable: true,
      },
      capabilities,
      ...(provenance.installMethod === "app_managed"
        ? { installMethod: provenance.installMethod, updateCapability: provenance.updateCapability }
        : {}),
    };
  }

  const version = extractVersionLine(output.stdout, output.stderr);
  if (!version) {
    return {
      status: "unhealthy",
      error: {
        category: "runtime_unavailable",
        code: "invalid_version_output",
        message: `Backend ${runtimeId} returned invalid version output`,
        retryable: true,
      },
      capabilities,
      ...(provenance.installMethod === "app_managed"
        ? { installMethod: provenance.installMethod, updateCapability: provenance.updateCapability }
        : {}),
    };
  }

  if (runtimeId === "opencode" && !isCompatibleOpenCodeVersion(version)) {
    return {
      status: "unhealthy",
      error: {
        category: "runtime_unavailable",
        code: "unsupported_opencode_cli_version",
        message: `Unsupported OpenCode CLI version: ${version}`,
        retryable: false,
      },
      capabilities,
    };
  }

  return {
    status: "healthy",
    version,
    capabilities,
    installMethod: provenance.installMethod,
    updateCapability: provenance.updateCapability,
  };
}

function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    const handle = setTimeout(resolve, 0);
    handle.unref?.();
  });
}

interface BinaryFingerprintRecord {
  execPath: string | null;
  shimTargetPath: string | null;
  fingerprint: string;
}

export interface RuntimeProbePiggybackDeps {
  readonly listRuntimeIds: () => readonly string[];
  readonly getKnownRuntime?: (runtimeId: string) => HostReadyRuntime | undefined;
  readonly applyRuntimeProbe: (runtime: HostReadyRuntime) => boolean;
  readonly isRuntimeUpdating?: (runtimeId: string) => boolean;
  readonly probeRuntime?: (runtimeId: BuiltinBackendId) => Promise<BackendProbe<BackendCapabilities>>;
  readonly resolveBinaryPath?: (runtimeId: BuiltinBackendId) => string | null;
  readonly fs?: BinaryFingerprintFs;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly stopSignal?: AbortSignal;
  readonly now?: () => number;
  readonly isStopping?: () => boolean;
  readonly machineRefreshCooldownMs?: number;
  readonly launchCooldownMs?: number;
  readonly reconnectCooldownMs?: number;
  readonly logger?: Pick<Logger, "info" | "warn">;
}

/**
 * Pure event-driven runtime re-probe piggyback ("搭便车").
 *
 * Hard guarantees:
 * - Zero periodic timers (`setInterval`) and zero manual refresh endpoints.
 * - Never piggybacked on heartbeat/ping timers.
 * - Session-launch check is `<0.2ms` (`realpath` + `stat` only, zero subprocesses when unchanged).
 * - Live re-probes are truly async (`execFile`), deferred off the caller stack, and yield
 *   macrotasks between runtimes so the daemon event loop is never frozen.
 * - Transient probe failures (`ETXTBSY`, timeouts, `version_probe_failed`) NEVER downgrade a
 *   healthy runtime and NEVER commit the binary fingerprint, so upgrades retry cleanly.
 * - Diff-only: emits `ready` ONLY when version/status/provenance actually changed.
 * - Never kills or interrupts running Bot or Work Thread sessions.
 */
export class RuntimeProbePiggyback {
  private readonly fingerprints = new Map<string, BinaryFingerprintRecord>();
  private readonly lastLaunchProbeAt = new Map<string, number>();
  private readonly inFlightByRuntime = new Map<string, Promise<void>>();
  private inFlightMachineRefresh: Promise<void> | null = null;
  private lastDiscoverRefreshAt = -Infinity;
  private lastReconnectRefreshAt = -Infinity;

  constructor(private readonly deps: RuntimeProbePiggybackDeps) {}

  private get platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  private get env(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env;
  }

  private statFingerprintPart(targetPath: string | null): string {
    if (!targetPath) return "none";
    const realpathSyncFn = this.deps.fs?.realpathSync ?? ((p) => fs.realpathSync(p));
    const statSyncFn = this.deps.fs?.statSync ?? ((p) => fs.statSync(p));
    try {
      const realPath = realpathSyncFn(targetPath);
      const stat = statSyncFn(realPath);
      return `${realPath}\0${stat.mtimeMs}\0${stat.size}`;
    } catch {
      return "missing";
    }
  }

  private computeFingerprint(execPath: string | null, shimTargetPath: string | null): string {
    if (!execPath) return "missing";
    const primary = this.statFingerprintPart(execPath);
    if (primary === "missing") return "missing";
    if (!shimTargetPath) return primary;
    const targetPart = this.statFingerprintPart(shimTargetPath);
    return `${primary}\u0001${targetPart}`;
  }

  private resolveExecPath(runtimeId: BuiltinBackendId): string | null {
    if (this.deps.resolveBinaryPath) {
      return this.deps.resolveBinaryPath(runtimeId);
    }
    return resolveRuntimeBinaryNoSubprocess(runtimeId, {
      platform: this.platform,
      env: this.env,
      homeDir: this.deps.homeDir,
      fs: this.deps.fs,
    });
  }

  private captureSnapshot(runtimeId: BuiltinBackendId): BinaryFingerprintRecord {
    const execPath = this.resolveExecPath(runtimeId);
    const shimTargetPath = parseWindowsShimTargetPath(execPath, this.platform, this.deps.fs ?? {});
    return {
      execPath,
      shimTargetPath,
      fingerprint: this.computeFingerprint(execPath, shimTargetPath),
    };
  }

  seedBaselines(): void {
    try {
      for (const id of this.deps.listRuntimeIds()) {
        const canonical = normalizeRuntimeId(id);
        if (!canonical || !BINARY_CANDIDATES_BY_RUNTIME[canonical]) continue;
        this.fingerprints.set(canonical, this.captureSnapshot(canonical));
      }
    } catch {
      // Never disrupt daemon startup on unreadable PATH entries.
    }
  }

  recordRuntimeUpdated(runtimeId: string): void {
    try {
      const canonical = normalizeRuntimeId(runtimeId);
      if (!canonical || !BINARY_CANDIDATES_BY_RUNTIME[canonical]) return;
      this.fingerprints.set(canonical, this.captureSnapshot(canonical));
    } catch {
      // ignore fs read errors
    }
  }

  onSessionLaunch(runtimeId: string): Promise<void> | void {
    try {
      if (this.deps.isStopping?.()) return;
      const canonical = normalizeRuntimeId(runtimeId);
      if (!canonical || !BINARY_CANDIDATES_BY_RUNTIME[canonical]) return;
      if (this.deps.isRuntimeUpdating?.(canonical)) return;

      const existing = this.fingerprints.get(canonical);
      if (!existing) {
        this.fingerprints.set(canonical, this.captureSnapshot(canonical));
        return;
      }

      let currentExecPath = existing.execPath;
      let currentShimTarget = existing.shimTargetPath;
      let currentFp = this.computeFingerprint(currentExecPath, currentShimTarget);
      if (currentFp === "missing") {
        const rediscovered = this.captureSnapshot(canonical);
        currentExecPath = rediscovered.execPath;
        currentShimTarget = rediscovered.shimTargetPath;
        currentFp = rediscovered.fingerprint;
      }

      if (currentFp === existing.fingerprint) {
        return;
      }

      const nowMs = (this.deps.now ?? Date.now)();
      const cooldownMs = this.deps.launchCooldownMs ?? DEFAULT_PIGGYBACK_LAUNCH_COOLDOWN_MS;
      const lastAt = this.lastLaunchProbeAt.get(canonical) ?? -Infinity;
      if (nowMs - lastAt < cooldownMs) {
        return;
      }

      this.lastLaunchProbeAt.set(canonical, nowMs);
      return this.scheduleSingleRuntimeProbe(canonical);
    } catch {
      return;
    }
  }

  onDiscoverModels(): Promise<void> {
    try {
      if (this.deps.isStopping?.()) return Promise.resolve();
      const nowMs = (this.deps.now ?? Date.now)();
      const cooldownMs = this.deps.machineRefreshCooldownMs ?? DEFAULT_PIGGYBACK_MACHINE_COOLDOWN_MS;
      if (nowMs - this.lastDiscoverRefreshAt < cooldownMs) return Promise.resolve();
      this.lastDiscoverRefreshAt = nowMs;
      return this.refreshAllRuntimes();
    } catch {
      return Promise.resolve();
    }
  }

  onReconnect(): Promise<void> {
    try {
      if (this.deps.isStopping?.()) return Promise.resolve();
      const nowMs = (this.deps.now ?? Date.now)();
      const cooldownMs = this.deps.reconnectCooldownMs ?? DEFAULT_PIGGYBACK_RECONNECT_COOLDOWN_MS;
      if (nowMs - this.lastReconnectRefreshAt < cooldownMs) return Promise.resolve();
      this.lastReconnectRefreshAt = nowMs;
      return this.refreshAllRuntimes();
    } catch {
      return Promise.resolve();
    }
  }

  private scheduleSingleRuntimeProbe(runtimeId: BuiltinBackendId): Promise<void> {
    const active = this.inFlightByRuntime.get(runtimeId);
    if (active) return active;

    const pending = (async () => {
      try {
        await yieldMacrotask();
        await this.executeSingleRuntimeProbe(runtimeId);
      } catch (error) {
        this.deps.logger?.warn("piggyback runtime probe failed", {
          runtimeId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })().finally(() => {
      if (this.inFlightByRuntime.get(runtimeId) === pending) {
        this.inFlightByRuntime.delete(runtimeId);
      }
    });

    this.inFlightByRuntime.set(runtimeId, pending);
    return pending;
  }

  private refreshAllRuntimes(): Promise<void> {
    if (this.inFlightMachineRefresh) return this.inFlightMachineRefresh;
    const pending = (async () => {
      try {
        await yieldMacrotask();
        for (const id of this.deps.listRuntimeIds()) {
          if (this.deps.isStopping?.()) return;
          const canonical = normalizeRuntimeId(id);
          if (!canonical || !BINARY_CANDIDATES_BY_RUNTIME[canonical]) continue;
          if (this.deps.isRuntimeUpdating?.(canonical)) continue;
          await this.scheduleSingleRuntimeProbe(canonical);
          await yieldMacrotask();
        }
      } catch (error) {
        this.deps.logger?.warn("piggyback machine runtime refresh failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })().finally(() => {
      if (this.inFlightMachineRefresh === pending) {
        this.inFlightMachineRefresh = null;
      }
    });
    this.inFlightMachineRefresh = pending;
    return pending;
  }

  private async executeSingleRuntimeProbe(runtimeId: BuiltinBackendId): Promise<void> {
    if (this.deps.isStopping?.() || this.deps.isRuntimeUpdating?.(runtimeId)) return;

    const existing = this.deps.getKnownRuntime?.(runtimeId);
    const preProbeSnapshot = this.captureSnapshot(runtimeId);

    // Avoid spawning probes or emitting spurious `lastError` diffs when an already-unhealthy
    // missing CLI is still absent on disk.
    if (
      !this.deps.probeRuntime
      && runtimeId !== "pi"
      && !preProbeSnapshot.execPath
      && existing?.status === "unhealthy"
      && (!existing.lastError || MISSING_BINARY_ERROR_CODES.has(existing.lastError))
    ) {
      this.fingerprints.set(runtimeId, preProbeSnapshot);
      return;
    }

    const probe = this.deps.probeRuntime
      ? await this.deps.probeRuntime(runtimeId)
      : await probeRuntimeLightweightAsync(runtimeId, {
          execPath: preProbeSnapshot.execPath,
          shimTargetPath: preProbeSnapshot.shimTargetPath,
          platform: this.platform,
          env: this.env,
          homeDir: this.deps.homeDir,
          stopSignal: this.deps.stopSignal,
          fs: this.deps.fs,
        });

    if (this.deps.isStopping?.() || this.deps.isRuntimeUpdating?.(runtimeId)) return;

    if (probe.status === "healthy") {
      // Never promote an unhealthy ACP-gated runtime (agy, grok) or a runtime that failed an
      // external adapter gate (outside our verified definitive codes) via bare `--version` alone.
      if (
        existing?.status === "unhealthy"
        && (ACP_GATED_RUNTIMES.has(runtimeId)
          || (existing.lastError !== undefined && !DEFINITIVE_UNHEALTHY_CODES.has(existing.lastError)))
      ) {
        this.fingerprints.set(runtimeId, preProbeSnapshot);
        return;
      }

      const nextRuntime: HostReadyRuntime = {
        id: runtimeId,
        status: "healthy",
        ...(clampVersion(probe.version) ? { version: clampVersion(probe.version) } : {}),
        ...(probe.installMethod !== undefined ? { installMethod: probe.installMethod } : {}),
        ...(probe.updateCapability !== undefined ? { updateCapability: probe.updateCapability } : {}),
      };
      const changed = this.deps.applyRuntimeProbe(nextRuntime);
      this.fingerprints.set(runtimeId, preProbeSnapshot);
      if (changed) {
        this.deps.logger?.info("piggyback runtime probe detected change", {
          runtimeId,
          status: nextRuntime.status,
          version: nextRuntime.version,
        });
      }
      return;
    }

    const errorCode = probe.error.code ?? "probe_failed";
    // Transient probe failure (`ETXTBSY`, `EBUSY`, `probe_timeout`, `version_probe_failed`, etc.):
    // do NOT downgrade a healthy runtime and do NOT commit `preProbeSnapshot` so the next launch retries.
    if (!DEFINITIVE_UNHEALTHY_CODES.has(errorCode)) {
      this.deps.logger?.warn("piggyback runtime probe transient failure; keeping current state", {
        runtimeId,
        code: errorCode,
      });
      return;
    }

    // Missing -> still missing: preserve existing missing-binary `lastError` so diff-only emits 0 ready frames.
    if (
      existing?.status === "unhealthy"
      && MISSING_BINARY_ERROR_CODES.has(errorCode)
      && (!existing.lastError || MISSING_BINARY_ERROR_CODES.has(existing.lastError))
    ) {
      this.fingerprints.set(runtimeId, preProbeSnapshot);
      return;
    }

    const nextRuntime: HostReadyRuntime = {
      id: runtimeId,
      status: "unhealthy",
      lastError: errorCode,
      lastErrorAt: new Date((this.deps.now ?? Date.now)()).toISOString(),
      ...(probe.installMethod !== undefined ? { installMethod: probe.installMethod } : {}),
      ...(probe.updateCapability !== undefined ? { updateCapability: probe.updateCapability } : {}),
    };
    const changed = this.deps.applyRuntimeProbe(nextRuntime);
    this.fingerprints.set(runtimeId, preProbeSnapshot);
    if (changed) {
      this.deps.logger?.info("piggyback runtime probe detected change", {
        runtimeId,
        status: nextRuntime.status,
        lastError: nextRuntime.lastError,
      });
    }
  }
}
