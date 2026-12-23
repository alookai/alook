import { readDaemonOwnership, sameDaemonOwnership, type DaemonOwnership, type DaemonOwnerContext } from "./daemon-ownership.js";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { parseReleaseVersion } from "@alook/shared";
import {
  DaemonUpdateStatusCodeSchema,
  DaemonUpdateStatusPhaseSchema,
  type DaemonUpdateStatusCode,
  type DaemonUpdateStatusPhase,
} from "@alook/shared/community-cli-contract";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import { applySystemProxyEnv, detectSystemProxy, hasExplicitProxyEnv } from "../daemon/system-proxy.js";
import type { Logger } from "../logger.js";
import { daemonDirById, isValidExternalPid, pidfilePathById, readPidFile } from "./daemon-state.js";
import { ensurePrivateDir, writePrivateJsonAtomic } from "./private-json-file.js";
import { ALOOK_TOKEN_REDACTION_RE } from "../util/security.js";
import { readDaemonVersion } from "../version.js";
import { ALOOK_INSTALL_SOURCE_ENV, resolveDaemonInstallSource, type DaemonInstallSource } from "./daemon-install-source.js";
import {
  ALOOK_DAEMON_SLOT_ID_ENV,
  ALOOK_MANAGED_ROOT_ENV,
  ALOOK_RELEASE_CHANNEL_ENV,
  resolveDefaultManagedRoot,
} from "./managed-slot-store.js";
import {
  prepareManagedSlotReplacement,
  resolveManagedReleaseChannel,
  type ManagedSlotFetchFn,
} from "./managed-slot-update.js";
import type { ManagedReleaseChannel } from "./managed-slot-verify.js";

const UPDATE_INTENT_SCHEMA_VERSION = 1;

const UPDATE_LOG_MAX_BYTES = 512 * 1024;

const UPDATE_LOG_KEEP_BYTES = 256 * 1024;

const UPDATE_RETRY_LOG_TAIL_BYTES = 8 * 1024;

export const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 30_000, 45_000];

export const DEFAULT_HELPER_TIMEOUT_MS = 180_000;

const DEFAULT_HELPER_KILL_GRACE_MS = 5_000;

const LAST_UPDATE_STATUS_MAX_AGE_MS = 5 * 60_000;

const ALLOWED_INJECTED_PROXY_KEYS = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]);

const STRIPPED_SELF_UPDATE_NPM_EXACT = new Set([
  "NPM_EXECPATH",
  "NPM_NODE_EXECPATH",
  "NPM_COMMAND",
  "NPM_CONFIG_PREFER_ONLINE",
  "NPM_CONFIG_YES",
  "NPM_CONFIG_AUDIT",
  "NPM_CONFIG_LOCAL_PREFIX",
  "NPM_CONFIG_GLOBAL_PREFIX",
  "INIT_CWD",
]);

const SELF_UPDATE_INJECTED_PROXY_KEYS_ENV = "ALOOK_SELF_UPDATE_INJECTED_PROXY_KEYS";

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

export function stripSelfUpdateInheritedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const injected = new Set<string>();
  let npmNodeExecPath: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (!value) continue;
    const upper = key.toUpperCase();
    if (upper === "NPM_NODE_EXECPATH") {
      npmNodeExecPath = value;
      continue;
    }
    if (upper !== SELF_UPDATE_INJECTED_PROXY_KEYS_ENV) continue;
    for (const token of value.split(",")) {
      const proxyKey = token.trim().toUpperCase();
      if (ALLOWED_INJECTED_PROXY_KEYS.has(proxyKey)) injected.add(proxyKey);
    }
  }
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (
      upper === SELF_UPDATE_INJECTED_PROXY_KEYS_ENV
      || injected.has(upper)
      || STRIPPED_SELF_UPDATE_NPM_EXACT.has(upper)
      || (upper === "NODE" && npmNodeExecPath !== undefined && value === npmNodeExecPath)
      || upper.startsWith("NPM_LIFECYCLE_")
      || upper.startsWith("NPM_PACKAGE_")
    ) continue;
    result[key] = value;
  }
  return result;
}

export interface DaemonUpdateStatusEvent {
  phase: DaemonUpdateStatusPhase;
  code: DaemonUpdateStatusCode;
}

export interface DaemonUpdateIntent extends DaemonOwnership {
  schemaVersion: 1;
  requestId: string;
  managedRoot?: string;
  minSecurityVersion?: string;
  manifestTimestamp?: number;
}

export interface DaemonSelfUpdateContext extends DaemonOwnerContext {
  installSource?: DaemonInstallSource;
  managedRoot?: string;
  releaseChannel?: ManagedReleaseChannel;
  currentVersion?: string;
}

export interface SelfUpdateDeps {
  spawnProcess?: typeof spawn;
  npmExecPath?: string;
  npmLaunchEnv?: NodeJS.ProcessEnv;
  npmLaunchPlatform?: NodeJS.Platform;
  npmLaunchNodePath?: string;
  npmLaunchFileProbe?: NpmLaunchFileProbe;
  managedReleaseBaseUrl?: string;
  managedPublicKeys?: readonly string[];
  managedFetchFn?: ManagedSlotFetchFn;
  detectSystemProxy?: (
    platform: NodeJS.Platform,
    options?: { signal?: AbortSignal },
  ) => Promise<Record<string, string>> | Record<string, string>;
  helperTimeoutMs?: number;
  helperKillGraceMs?: number;
  onStatus?: (status: DaemonUpdateStatusEvent) => void;
  stopSignal?: AbortSignal;
  logger?: Pick<Logger, "info" | "warn">;
}

export interface NpmLaunchCommand {
  file: string;
  prefixArgs: string[];
}

export interface NpmLaunchFileProbe {
  isFile(filePath: string): boolean;
  isExecutable(filePath: string): boolean;
}

function intentPath(baseDir: string, machineId: string): string {
  return path.join(daemonDirById(baseDir, machineId), "update-intent.json");
}

export function updateLogPath(baseDir: string, machineId: string): string {
  return path.join(daemonDirById(baseDir, machineId), "update.log");
}

export function updatePackageMapPath(baseDir: string, machineId: string): string {
  return path.join(daemonDirById(baseDir, machineId), "update-package-map.json");
}

export function lastUpdateStatusPath(baseDir: string, machineId: string): string {
  return path.join(daemonDirById(baseDir, machineId), "last-update-status.json");
}

export function writeLastUpdateStatusMarker(
  baseDir: string,
  machineId: string,
  status: DaemonUpdateStatusEvent & { at?: string; daemonVersion?: string },
): void {
  try {
    writePrivateJsonAtomic(lastUpdateStatusPath(baseDir, machineId), {
      phase: status.phase,
      code: status.code,
      at: status.at ?? new Date().toISOString(),
      ...(status.daemonVersion ? { daemonVersion: status.daemonVersion } : {}),
    });
  } catch {}
}

export function removeLastUpdateStatusMarker(baseDir: string, machineId: string): void {
  try { fs.unlinkSync(lastUpdateStatusPath(baseDir, machineId)); } catch {}
}

export function peekLastUpdateStatusMarker(
  baseDir: string,
  machineId: string,
  options: { nowMs?: number; maxAgeMs?: number; currentVersion?: string } = {},
): DaemonUpdateStatusEvent | null {
  const filePath = lastUpdateStatusPath(baseDir, machineId);
  let raw: string;
  try {
    if (!fs.lstatSync(filePath).isFile()) return null;
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as { phase?: unknown; code?: unknown; at?: unknown; daemonVersion?: unknown };
    const phase = DaemonUpdateStatusPhaseSchema.safeParse(parsed.phase);
    const code = DaemonUpdateStatusCodeSchema.safeParse(parsed.code);
    if (!phase.success || !code.success || typeof parsed.at !== "string") {
      removeLastUpdateStatusMarker(baseDir, machineId);
      return null;
    }
    if (
      options.currentVersion !== undefined
      && typeof parsed.daemonVersion === "string"
      && parsed.daemonVersion !== options.currentVersion
    ) {
      removeLastUpdateStatusMarker(baseDir, machineId);
      return null;
    }
    const atMs = Date.parse(parsed.at);
    const nowMs = options.nowMs ?? Date.now();
    const maxAgeMs = options.maxAgeMs ?? LAST_UPDATE_STATUS_MAX_AGE_MS;
    if (!Number.isFinite(atMs) || nowMs - atMs > maxAgeMs || atMs - nowMs > 60_000) {
      removeLastUpdateStatusMarker(baseDir, machineId);
      return null;
    }
    return { phase: phase.data, code: code.data };
  } catch {
    removeLastUpdateStatusMarker(baseDir, machineId);
    return null;
  }
}

function scrub(value: unknown): string {
  return (value instanceof Error ? value.message : String(value))
    .replace(ALOOK_TOKEN_REDACTION_RE, "[redacted-token]")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 1_024);
}

export function appendUpdateLog(baseDir: string, machineId: string, event: string, fields: Record<string, unknown> = {}): void {
  const filePath = updateLogPath(baseDir, machineId);
  ensurePrivateDir(path.dirname(filePath));
  try {
    if (fs.existsSync(filePath) && fs.statSync(filePath).size > UPDATE_LOG_MAX_BYTES) {
      const data = fs.readFileSync(filePath);
      fs.writeFileSync(filePath, data.subarray(Math.max(0, data.length - UPDATE_LOG_KEEP_BYTES)), { mode: 0o600 });
    }
    const safeFields = Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, scrub(value)]));
    fs.appendFileSync(filePath, `${JSON.stringify({ time: new Date().toISOString(), event, ...safeFields })}\n`, { mode: 0o600 });
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Update logging is diagnostic only and cannot own process correctness.
  }
}

export function readIntent(baseDir: string, machineId: string): DaemonUpdateIntent {
  const filePath = intentPath(baseDir, machineId);
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile()) throw new Error("unsafe daemon update intent type");
  fs.chmodSync(filePath, 0o600);
  const value = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<DaemonUpdateIntent>;
  if (
    value.schemaVersion !== UPDATE_INTENT_SCHEMA_VERSION
    || typeof value.requestId !== "string"
    || !REQUEST_ID_PATTERN.test(value.requestId)
    || !isValidExternalPid(value.pid)
    || typeof value.machineId !== "string"
    || typeof value.startedAt !== "string"
    || typeof value.ownerToken !== "string"
  ) throw new Error("invalid daemon update intent");
  return value as DaemonUpdateIntent;
}

export function removeIntentIfMatches(baseDir: string, machineId: string, requestId: string): void {
  try {
    const current = readIntent(baseDir, machineId);
    if (current.requestId === requestId) fs.unlinkSync(intentPath(baseDir, machineId));
  } catch {  }
}

const defaultNpmLaunchFileProbe: NpmLaunchFileProbe = {
  isFile(filePath) {
    try {
      return fs.statSync(filePath).isFile();
    } catch {
      return false;
    }
  },
  isExecutable(filePath) {
    try {
      fs.accessSync(filePath, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
};

function pathEnvironmentKey(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform !== "win32") return "PATH";
  return Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
}

function pathEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  return env[pathEnvironmentKey(env, platform)];
}

function normalizePathEntry(value: string, platform: NodeJS.Platform): string {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const normalized = pathApi.normalize(value);
  const root = pathApi.parse(normalized).root;
  const trimmed = normalized === root ? normalized : normalized.replace(/[\\/]+$/, "");
  return platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

export function envWithNodeDirOnPath(
  env: NodeJS.ProcessEnv = process.env,
  nodePath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(nodePath)) return { ...env };
  const nodeDir = pathApi.dirname(nodePath);
  if (!nodeDir) return { ...env };

  const key = pathEnvironmentKey(env, platform);
  const existing = env[key];
  const entries = existing ? existing.split(pathApi.delimiter).filter((entry) => entry.length > 0) : [];
  const target = normalizePathEntry(nodeDir, platform);
  if (entries[0] && normalizePathEntry(entries[0], platform) === target) {
    return { ...env };
  }
  const nextEntries = [nodeDir, ...entries.filter((entry) => normalizePathEntry(entry, platform) !== target)];
  return {
    ...env,
    [key]: nextEntries.join(pathApi.delimiter),
  };
}

function siblingNpmCandidates(nodePath: string, platform: NodeJS.Platform): string[] {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(nodePath)) return [];
  const nodeDir = pathApi.dirname(nodePath);
  if (!nodeDir) return [];
  if (platform === "win32") {
    return [
      pathApi.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
      pathApi.join(nodeDir, "npm.exe"),
      pathApi.join(nodeDir, "npm.cmd"),
      pathApi.join(nodeDir, "npm.bat"),
      pathApi.join(nodeDir, "npm"),
    ];
  }
  return [
    pathApi.resolve(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    pathApi.join(nodeDir, "npm"),
  ];
}

function launchFromNpmPath(args: {
  npmPath: string;
  platform: NodeJS.Platform;
  nodePath: string;
  probe: NpmLaunchFileProbe;
  requireExecutable: boolean;
}): NpmLaunchCommand | null {
  const pathApi = args.platform === "win32" ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(args.npmPath) || !args.probe.isFile(args.npmPath)) return null;
  const extension = pathApi.extname(args.npmPath).toLowerCase();
  if ([".js", ".cjs", ".mjs"].includes(extension)) {
    return { file: args.nodePath, prefixArgs: [args.npmPath] };
  }
  if (args.platform === "win32" && [".cmd", ".bat"].includes(extension)) {
    const cliPath = pathApi.join(pathApi.dirname(args.npmPath), "node_modules", "npm", "bin", "npm-cli.js");
    return args.probe.isFile(cliPath)
      ? { file: args.nodePath, prefixArgs: [cliPath] }
      : null;
  }
  if (args.requireExecutable && !args.probe.isExecutable(args.npmPath)) return null;
  return { file: args.npmPath, prefixArgs: [] };
}

export function resolveNpmLaunchCommand(options: {
  npmExecPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  nodePath?: string;
  probe?: NpmLaunchFileProbe;
} = {}): NpmLaunchCommand {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const nodePath = options.nodePath ?? process.execPath;
  const probe = options.probe ?? defaultNpmLaunchFileProbe;
  const inherited = options.npmExecPath ?? env.npm_execpath;
  if (inherited) {
    const launch = launchFromNpmPath({
      npmPath: inherited,
      platform,
      nodePath,
      probe,
      requireExecutable: platform !== "win32",
    });
    if (launch) return launch;
  }

  for (const candidate of siblingNpmCandidates(nodePath, platform)) {
    const launch = launchFromNpmPath({
      npmPath: candidate,
      platform,
      nodePath,
      probe,
      requireExecutable: platform !== "win32",
    });
    if (launch) return launch;
  }

  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const names = platform === "win32" ? ["npm.exe", "npm.cmd", "npm.bat", "npm"] : ["npm"];
  const pathValue = pathEnvironment(env, platform);
  for (const directory of pathValue?.split(pathApi.delimiter) ?? []) {
    if (!directory || !pathApi.isAbsolute(directory)) continue;
    for (const name of names) {
      const launch = launchFromNpmPath({
        npmPath: pathApi.join(directory, name),
        platform,
        nodePath,
        probe,
        requireExecutable: platform !== "win32",
      });
      if (launch) return launch;
    }
  }
  throw new Error("npm launch context unavailable and no safe npm executable was found on PATH or beside Node; daemon remains online");
}

function readTestPackageMap(baseDir: string, machineId: string): Record<string, string> | null {
  if (process.env.NODE_ENV !== "test") return null;
  const filePath = updatePackageMapPath(baseDir, machineId);
  if (!fs.existsSync(filePath)) return null;
  const stat = fs.lstatSync(filePath);
  if (!stat.isFile()) throw new Error("unsafe daemon update package map type");
  if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    throw new Error("daemon update package map must be mode 0600");
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid daemon update package map");
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key !== "latest" && !parseReleaseVersion(key)) throw new Error("invalid daemon update package map key");
    if (typeof value !== "string" || !path.isAbsolute(value)) throw new Error("invalid daemon update package map value");
    result[key] = value;
  }
  return result;
}

export function packageSpec(baseDir: string, machineId: string, version: "latest" | string): string {
  const mapped = readTestPackageMap(baseDir, machineId)?.[version];
  if (mapped) return mapped;
  return `@alook/daemon@${version}`;
}

export function fixedNpmArgs(args: {
  packageSpec: string;
  command: "replace" | "resume";
  machineId: string;
  baseDir: string;
  requestId: string;
}): string[] {
  return [
    "exec",
    "--yes",
    "--no-audit",
    `--package=${args.packageSpec}`,
    "--",
    "alook-daemon",
    "daemon",
    args.command,
    "--id",
    args.machineId,
    "--base-dir",
    args.baseDir,
    "--request-id",
    args.requestId,
  ];
}

export function openUpdateLog(baseDir: string, machineId: string): number {
  appendUpdateLog(baseDir, machineId, "helper_spawn_requested");
  const filePath = updateLogPath(baseDir, machineId);
  const fd = fs.openSync(filePath, "a", 0o600);
  fs.chmodSync(filePath, 0o600);
  return fd;
}

function readAttemptLogTail(baseDir: string, machineId: string, startOffset: number): string {
  try {
    const filePath = updateLogPath(baseDir, machineId);
    if (!fs.lstatSync(filePath).isFile()) return "";
    const fd = fs.openSync(filePath, "r");
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return "";
      const rotated = stat.size < startOffset;
      const from = Math.max(rotated ? 0 : startOffset, stat.size - UPDATE_RETRY_LOG_TAIL_BYTES);
      const length = stat.size - from;
      if (length <= 0) return "";
      const buffer = Buffer.alloc(length);
      const bytesRead = fs.readSync(fd, buffer, 0, length, from);
      const tail = buffer.subarray(0, bytesRead).toString("utf8");
      if (!rotated) return tail;
      const marker = '"event":"helper_spawn_requested"';
      const markerIndex = tail.lastIndexOf(marker);
      return markerIndex === -1 ? "" : tail.slice(markerIndex + marker.length);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

const PERMISSION_ERROR_RE = /\b(?:EACCES|EPERM)\b|permission denied/i;
const NPM_MISSING_RE = /no safe npm executable|npm launch context unavailable/i;
const NPM_TRANSIENT_RE = /\b(?:ETARGET|E404|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTEMPTY|EBUSY|E502|E503|E504)\b|No matching version found|is not in this registry|fetch failed/i;

function isRetryablePropagationOutput(output: string): boolean {
  return output.includes('"event":"replacement_not_newer"') || NPM_TRANSIENT_RE.test(output);
}

function classifySpawnOrProcessError(error: unknown): DaemonUpdateStatusCode {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "EACCES" || code === "EPERM" || PERMISSION_ERROR_RE.test(message)) return "permission_denied";
  if (code === "ENOENT" || NPM_MISSING_RE.test(message)) return "npm_not_found";
  if (/ownership changed/i.test(message)) return "ownership_mismatch";
  return "update_failed";
}

function classifyExitOutput(output: string): DaemonUpdateStatusCode {
  if (output.includes('"event":"replacement_not_newer"')) return "not_newer";
  if (PERMISSION_ERROR_RE.test(output)) return "permission_denied";
  if (/\bEBADENGINE\b|unsupported engine/i.test(output)) return "node_unsupported";
  if (NPM_MISSING_RE.test(output) || /\bENOENT\b.*npm/i.test(output)) return "npm_not_found";
  if (NPM_TRANSIENT_RE.test(output) || /\bENOTFOUND\b/.test(output)) return "network_error";
  if (/ownership changed/i.test(output)) return "ownership_mismatch";
  if (/"event":"(?:replacement_terminal_failure|replacement_start_failed|replacement_aborted)"/.test(output)) {
    return "replacement_failed";
  }
  return "update_failed";
}

function signalHelperProcess(
  child: ChildProcess,
  platform: NodeJS.Platform,
  signal: "SIGTERM" | "SIGKILL",
  spawnProcess: typeof spawn,
): void {
  if (platform === "win32") {
    if (isValidExternalPid(child.pid)) {
      try {
        const killer = spawnProcess("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          env: sanitizeChildEnv(process.env),
          shell: false,
          windowsHide: true,
          stdio: "ignore",
        });
        killer.once?.("error", () => {
          try { child.kill("SIGKILL"); } catch {}
        });
        killer.unref?.();
        return;
      } catch {}
    }
    try { child.kill("SIGKILL"); } catch {}
    return;
  }
  try {
    if (isValidExternalPid(child.pid)) {
      process.kill(-child.pid, signal);
      return;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ESRCH") return;
  }
  try {
    child.kill(signal);
  } catch {}
}

export function createDaemonSelfUpdateHandler(
  context: DaemonSelfUpdateContext,
  deps: SelfUpdateDeps = {},
): () => void {
  let updateInFlight: ChildProcess | null = null;
  let preparingLaunch = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdogOwner: ChildProcess | null = null;
  const helperTimeoutMs = deps.helperTimeoutMs ?? DEFAULT_HELPER_TIMEOUT_MS;
  const helperKillGraceMs = deps.helperKillGraceMs ?? DEFAULT_HELPER_KILL_GRACE_MS;

  const hasActiveHelper = (): boolean => preparingLaunch || updateInFlight !== null;

  const emitStatus = (status: DaemonUpdateStatusEvent): void => {
    try { deps.onStatus?.(status); } catch {}
  };

  const clearTimeoutWatchdog = (): void => {
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
    watchdogOwner = null;
  };

  const cancelPending = (): void => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    clearTimeoutWatchdog();
  };
  deps.stopSignal?.addEventListener("abort", cancelPending, { once: true });

  const spawnPreparedAttempt = (
    attempt: number,
    platform: NodeJS.Platform,
    npmLaunch: NpmLaunchCommand,
    requestId: string,
    detectedProxyEnv?: Record<string, string>,
  ): void => {
    if (deps.stopSignal?.aborted) {
      removeIntentIfMatches(context.baseDir, context.machineId, requestId);
      return;
    }
    const rawEnv = envWithNodeDirOnPath(
      deps.npmLaunchEnv ?? process.env,
      deps.npmLaunchNodePath ?? process.execPath,
      platform,
    );
    let injectedProxyKeys: string[] = [];
    if (detectedProxyEnv) {
      try { injectedProxyKeys = applySystemProxyEnv(rawEnv, detectedProxyEnv, platform); } catch {}
    }
    const childEnv = sanitizeChildEnv(rawEnv, {
      npm_config_prefer_online: "true",
      [SELF_UPDATE_INJECTED_PROXY_KEYS_ENV]: injectedProxyKeys.length > 0 ? injectedProxyKeys.join(",") : undefined,
    });
    const spawnFn = deps.spawnProcess ?? spawn;
    const logFd = openUpdateLog(context.baseDir, context.machineId);
    const logStartOffset = fs.fstatSync(logFd).size;
    try {
      const child = spawnFn(npmLaunch.file, [
        ...npmLaunch.prefixArgs,
        ...fixedNpmArgs({
          packageSpec: packageSpec(context.baseDir, context.machineId, "latest"),
          command: "replace",
          machineId: context.machineId,
          baseDir: context.baseDir,
          requestId,
        }),
      ], {
        env: childEnv,
        detached: true,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", logFd, logFd],
      });
      updateInFlight = child;
      let settled = false;
      let childKillTimer: ReturnType<typeof setTimeout> | null = null;
      const clearChildKillTimer = (): void => {
        if (childKillTimer !== null) {
          clearTimeout(childKillTimer);
          childKillTimer = null;
        }
      };
      clearTimeoutWatchdog();
      watchdogOwner = child;
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        if (settled || deps.stopSignal?.aborted) return;
        settled = true;
        if (updateInFlight === child) updateInFlight = null;
        removeIntentIfMatches(context.baseDir, context.machineId, requestId);
        if (platform === "win32") {
          signalHelperProcess(child, platform, "SIGKILL", spawnFn);
        } else {
          signalHelperProcess(child, platform, "SIGTERM", spawnFn);
          childKillTimer = setTimeout(() => {
            childKillTimer = null;
            if (child.exitCode === null && child.signalCode === null) {
              signalHelperProcess(child, platform, "SIGKILL", spawnFn);
            }
          }, helperKillGraceMs);
          childKillTimer.unref?.();
        }
        appendUpdateLog(context.baseDir, context.machineId, "helper_timeout", {
          attempt,
          timeoutMs: helperTimeoutMs,
        });
        deps.logger?.warn("daemon self-update helper timed out", {
          machineId: context.machineId,
          attempt,
          timeoutMs: helperTimeoutMs,
        });
        emitStatus({ phase: "failed", code: "helper_timeout" });
      }, helperTimeoutMs);
      timeoutTimer.unref?.();

      const finish = (
        event: string,
        fields: Record<string, unknown>,
        allowRetry: boolean,
        failureOverride?: { code: DaemonUpdateStatusCode },
      ): void => {
        clearChildKillTimer();
        if (watchdogOwner === child) clearTimeoutWatchdog();
        if (settled) return;
        settled = true;
        const attemptOutput = readAttemptLogTail(context.baseDir, context.machineId, logStartOffset);
        appendUpdateLog(context.baseDir, context.machineId, event, fields);
        if (updateInFlight === child) updateInFlight = null;
        removeIntentIfMatches(context.baseDir, context.machineId, requestId);
        const delayMs = DEFAULT_RETRY_DELAYS_MS[attempt];
        if (
          allowRetry
          && delayMs !== undefined
          && !deps.stopSignal?.aborted
          && isRetryablePropagationOutput(attemptOutput)
        ) {
          appendUpdateLog(context.baseDir, context.machineId, "helper_retry_scheduled", {
            attempt: attempt + 1,
            delayMs,
          });
          retryTimer = setTimeout(() => {
            retryTimer = null;
            launchAttempt(attempt + 1);
          }, delayMs);
          retryTimer.unref?.();
          return;
        }
        if (deps.stopSignal?.aborted) return;
        if (failureOverride) {
          emitStatus({ phase: "failed", code: failureOverride.code });
          return;
        }
        const exitCode = typeof fields.code === "number" ? fields.code : null;
        const signal = fields.signal ?? null;
        if (signal !== null || exitCode !== 0 || attemptOutput.includes('"event":"replacement_not_newer"')) {
          emitStatus({ phase: "failed", code: classifyExitOutput(attemptOutput) });
        }
      };
      child.once("exit", (code, signal) => finish("helper_exited", { code, signal }, signal === null));
      child.once("error", (error) => finish(
        "helper_process_error",
        { error },
        false,
        { code: classifySpawnOrProcessError(error) },
      ));
      child.unref();
      if (attempt === 0) emitStatus({ phase: "started", code: "helper_started" });
      deps.logger?.info("daemon self-update helper launched", { machineId: context.machineId, attempt });
    } finally {
      fs.closeSync(logFd);
    }
  };

  const spawnManagedAttempt = (
    attempt: number,
    platform: NodeJS.Platform,
    nodePath: string,
    cliEntryPath: string,
    slotVersion: string,
    managedRoot: string,
    channel: ManagedReleaseChannel,
    requestId: string,
  ): void => {
    if (deps.stopSignal?.aborted) {
      removeIntentIfMatches(context.baseDir, context.machineId, requestId);
      return;
    }
    const baseEnv = deps.npmLaunchEnv ?? process.env;
    const childEnv = sanitizeChildEnv(baseEnv, {
      NODE_OPTIONS: undefined,
      NODE_PATH: undefined,
      [ALOOK_INSTALL_SOURCE_ENV]: "managed-slot",
      [ALOOK_MANAGED_ROOT_ENV]: managedRoot,
      [ALOOK_DAEMON_SLOT_ID_ENV]: slotVersion,
      [ALOOK_RELEASE_CHANNEL_ENV]: channel,
    });
    const spawnFn = deps.spawnProcess ?? spawn;
    const logFd = openUpdateLog(context.baseDir, context.machineId);
    const logStartOffset = fs.fstatSync(logFd).size;
    try {
      const child = spawnFn(nodePath, [
        cliEntryPath,
        "daemon",
        "replace",
        "--id",
        context.machineId,
        "--base-dir",
        context.baseDir,
        "--request-id",
        requestId,
      ], {
        env: childEnv,
        detached: true,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", logFd, logFd],
      });
      updateInFlight = child;
      let settled = false;
      clearTimeoutWatchdog();
      watchdogOwner = child;
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        if (settled || deps.stopSignal?.aborted) return;
        settled = true;
        if (updateInFlight === child) updateInFlight = null;
        removeIntentIfMatches(context.baseDir, context.machineId, requestId);
        signalHelperProcess(child, platform, platform === "win32" ? "SIGKILL" : "SIGTERM", spawnFn);
        appendUpdateLog(context.baseDir, context.machineId, "helper_timeout", {
          attempt,
          timeoutMs: helperTimeoutMs,
        });
        emitStatus({ phase: "failed", code: "helper_timeout" });
      }, helperTimeoutMs);
      timeoutTimer.unref?.();

      const finish = (
        event: string,
        fields: Record<string, unknown>,
        failureOverride?: { code: DaemonUpdateStatusCode },
      ): void => {
        if (watchdogOwner === child) clearTimeoutWatchdog();
        if (settled) return;
        settled = true;
        const attemptOutput = readAttemptLogTail(context.baseDir, context.machineId, logStartOffset);
        appendUpdateLog(context.baseDir, context.machineId, event, fields);
        if (updateInFlight === child) updateInFlight = null;
        removeIntentIfMatches(context.baseDir, context.machineId, requestId);
        if (deps.stopSignal?.aborted) return;
        if (failureOverride) {
          emitStatus({ phase: "failed", code: failureOverride.code });
          return;
        }
        const exitCode = typeof fields.code === "number" ? fields.code : null;
        const signal = fields.signal ?? null;
        if (signal !== null || exitCode !== 0 || attemptOutput.includes('"event":"replacement_not_newer"')) {
          emitStatus({ phase: "failed", code: classifyExitOutput(attemptOutput) });
        }
      };
      child.once("exit", (code, signal) => finish("helper_exited", { code, signal }));
      child.once("error", (error) => finish(
        "helper_process_error",
        { error },
        { code: classifySpawnOrProcessError(error) },
      ));
      child.unref();
      if (attempt === 0) emitStatus({ phase: "started", code: "helper_started" });
      deps.logger?.info("managed daemon self-update helper launched", {
        machineId: context.machineId,
        slotVersion,
      });
    } finally {
      fs.closeSync(logFd);
    }
  };

  const launchAttempt = (attempt: number): void => {
    if (deps.stopSignal?.aborted || hasActiveHelper()) return;
    let requestId = "";
    const handleLaunchError = (error: unknown): void => {
      if (requestId) removeIntentIfMatches(context.baseDir, context.machineId, requestId);
      appendUpdateLog(context.baseDir, context.machineId, "helper_spawn_failed", { error });
      deps.logger?.warn("daemon self-update helper launch failed", { machineId: context.machineId, error: scrub(error) });
      emitStatus({ phase: "failed", code: classifySpawnOrProcessError(error) });
    };
    try {
      const current = readDaemonOwnership(readPidFile(pidfilePathById(context.baseDir, context.machineId)));
      if (!current || !sameDaemonOwnership(current, context)) throw new Error("daemon ownership changed before update launch");
      const platform = deps.npmLaunchPlatform ?? process.platform;
      const installSource = resolveDaemonInstallSource({
        explicit: context.installSource,
        env: deps.npmLaunchEnv ?? process.env,
      });
      if (installSource === "managed-slot") {
        const managedRoot = context.managedRoot ?? resolveDefaultManagedRoot(deps.npmLaunchEnv ?? process.env, platform);
        const currentVersion = context.currentVersion ?? readDaemonVersion();
        const channel = resolveManagedReleaseChannel({
          explicit: context.releaseChannel,
          env: deps.npmLaunchEnv ?? process.env,
          currentVersion,
        });
        const nodePath = deps.npmLaunchNodePath ?? process.execPath;
        preparingLaunch = true;
        void prepareManagedSlotReplacement({
          managedRoot,
          currentVersion,
          channel,
          releaseBaseUrl: deps.managedReleaseBaseUrl,
          publicKeys: deps.managedPublicKeys,
          fetchFn: deps.managedFetchFn,
        }).then((preparedSlot) => {
          preparingLaunch = false;
          if (deps.stopSignal?.aborted) return;
          if (preparedSlot.status === "up_to_date") {
            appendUpdateLog(context.baseDir, context.machineId, "replacement_not_newer", {
              currentVersion,
              candidateVersion: preparedSlot.version,
            });
            emitStatus({ phase: "failed", code: "not_newer" });
            return;
          }
          requestId = crypto.randomUUID();
          const intent: DaemonUpdateIntent = {
            schemaVersion: UPDATE_INTENT_SCHEMA_VERSION,
            requestId,
            managedRoot,
            minSecurityVersion: preparedSlot.minSecurityVersion,
            manifestTimestamp: preparedSlot.manifestTimestamp,
            ...current,
          };
          writePrivateJsonAtomic(intentPath(context.baseDir, context.machineId), intent);
          spawnManagedAttempt(
            attempt,
            platform,
            nodePath,
            preparedSlot.cliEntryPath,
            preparedSlot.version,
            managedRoot,
            channel,
            requestId,
          );
        }).catch((error: unknown) => {
          preparingLaunch = false;
          handleLaunchError(error);
        });
        return;
      }
      const npmLaunch = resolveNpmLaunchCommand({
        npmExecPath: deps.npmExecPath,
        env: deps.npmLaunchEnv,
        platform,
        nodePath: deps.npmLaunchNodePath,
        probe: deps.npmLaunchFileProbe,
      });
      requestId = crypto.randomUUID();
      const intent: DaemonUpdateIntent = {
        schemaVersion: UPDATE_INTENT_SCHEMA_VERSION,
        requestId,
        ...current,
      };
      writePrivateJsonAtomic(intentPath(context.baseDir, context.machineId), intent);
      const baseEnv = deps.npmLaunchEnv ?? process.env;
      const shouldDetectProxy = !hasExplicitProxyEnv(baseEnv)
        && !deps.stopSignal?.aborted
        && (deps.detectSystemProxy !== undefined || (process.env.NODE_ENV !== "test" && (platform === "darwin" || platform === "win32")));

      if (shouldDetectProxy) {
        const detector = deps.detectSystemProxy ?? detectSystemProxy;
        preparingLaunch = true;
        void Promise.resolve()
          .then(() => detector(platform, { signal: deps.stopSignal }))
          .catch(() => ({} as Record<string, string>))
          .then((proxyEnv) => {
            preparingLaunch = false;
            try {
              spawnPreparedAttempt(attempt, platform, npmLaunch, requestId, proxyEnv);
            } catch (error) {
              handleLaunchError(error);
            }
          });
        return;
      }

      spawnPreparedAttempt(attempt, platform, npmLaunch, requestId);
    } catch (error) {
      handleLaunchError(error);
    }
  };

  return () => {
    if (retryTimer === null) launchAttempt(0);
  };
}
