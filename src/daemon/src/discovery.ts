
import * as path from "path";
import * as fs from "fs";
import { fileURLToPath } from "url";
import { getDriver, listRuntimeIds, type AgentBackend, type RuntimeId } from "./drivers/index.js";
import type {
  BackendInstallMethod,
  BackendUpdateCapability,
  RuntimeReasoningCatalog,
} from "@alook/agent-driver";
import { readEnvCaseInsensitive, writeCliLink } from "@alook/agent-driver/host";
import { compareVersions, parseReleaseVersion } from "@alook/shared";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import { applyAccountEnvToBase } from "./accounts/account-env.js";
import { AccountStoreError, type ResolveAccountEnvFn } from "./accounts/account-store.js";
import { managedSlotEntryPath, readManagedCurrentPointer, resolveManagedRoot } from "./cli/managed-slot-update.js";
import { injectSystemProxyEnv } from "./daemon/system-proxy.js";
import { readDaemonVersion } from "./version.js";

export const AGENT_CLI_MISSING_CODE = "agent_cli_missing" as const;
export const AGENT_CLI_MISSING_MESSAGE =
  "Daemon CLI entrypoint is missing on disk (for example, an npx cache directory was cleaned). "
  + "Restart or update @alook/daemon to restore bot replies.";
export type ResolveAgentCliOptions = {
  daemonVersion?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform;
  execPath?: string; managedRoot?: string | null;
};

/**
 * Locate the Alook agent CLI entry point.
 *
 * This path gets symlinked (POSIX) or `.cmd`-wrapped (Windows) straight into
 * every spawned agent's PATH as `alook` (see `cliLink.ts`) — on POSIX the OS
 * execs it directly, so it MUST be a self-executable entrypoint. The raw TS
 * source (`cli/index.ts`) does NOT qualify: even with a shebang, executing it
 * without `tsx` leaves Node's ESM resolver looking for literal `./*.js`
 * sibling files that only exist once built, throwing `ERR_MODULE_NOT_FOUND`.
 *
 * Deliberately NOT a multi-candidate existence probe — this module always
 * compiles `src/discovery.ts` → `dist/discovery.js` (see tsconfig
 * `rootDir`/`outDir`), so `thisDir` unambiguously tells us which of the two
 * real deployment shapes we're in; there is exactly one correct answer per
 * shape, not a list of guesses to try:
 *   - running from `dist/` (built/published): the CLI entry is the sibling
 *     `dist/cli/index.js` — if it's missing, that's a real packaging bug.
 *   - running from `src/` (dev, via `tsx`): the CLI entry is the dev shim
 *     `scripts/alook-shim.mjs`, which execs the TS source through `tsx` so
 *     relative `.js` import specifiers resolve to their `.ts` siblings.
 *     (Deliberately never falls back to a possibly-stale prebuilt `dist/` —
 *     that would silently serve old CLI behavior after source edits.)
 *
 * Returns null if the one expected entry doesn't exist (caller should log a
 * warning) — never silently substitutes a different candidate.
 */
export function resolveAlookCliPath(moduleDir?: string): string | null {
  const thisDir = moduleDir ?? path.dirname(fileURLToPath(import.meta.url));

  const target =
    path.basename(thisDir) === "dist"
      ? path.resolve(thisDir, "cli", "index.js")
      : path.resolve(thisDir, "..", "scripts", "alook-shim.mjs");

  return fs.existsSync(target) ? target : null;
}

const pathApiFor = (platform: NodeJS.Platform) => (platform === "win32" ? path.win32 : path.posix);
export const isAlookBinShimPath = (p: string): boolean => /(?:^|[\\/])\.alook[\\/]bin(?:[\\/]|$)/i.test(p);
const lstatOrNull = (p: string): fs.Stats | null => {
  try { return fs.lstatSync(p); } catch { return null; }
};
const isDir = (p: string) => Boolean(lstatOrNull(p)?.isDirectory());
export function isRealNonShimCliFile(p: string): boolean {
  if (!p || isAlookBinShimPath(p) || !lstatOrNull(p)?.isFile()) return false;
  try { return !isAlookBinShimPath(fs.realpathSync(p)); } catch { return false; }
}
function resolveManagedSlotCliPath(opts?: ResolveAgentCliOptions): string | null {
  const env = opts?.env ?? process.env;
  const alookHome = readEnvCaseInsensitive(env, "ALOOK_HOME")?.trim();
  const explicitManaged = readEnvCaseInsensitive(env, "ALOOK_MANAGED_ROOT")?.trim() || null;
  const roots = opts?.managedRoot !== undefined
    ? [opts.managedRoot]
    : [explicitManaged, alookHome ? path.join(alookHome, "runtime") : null, resolveManagedRoot(env)];
  for (const root of new Set(roots)) {
    const slotsDir = root ? path.join(root, "slots") : null;
    if (!root || !slotsDir || !isDir(root) || !isDir(slotsDir)) continue;
    let active: string | undefined;
    try { active = readManagedCurrentPointer(root)?.currentSlot; } catch {}
    let scanned: string[] = [];
    try {
      scanned = fs.readdirSync(slotsDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && parseReleaseVersion(e.name) !== null)
        .map((e) => e.name)
        .sort((a, b) => compareVersions(parseReleaseVersion(b)!, parseReleaseVersion(a)!));
    } catch {}
    for (const ver of new Set([opts?.daemonVersion ?? readDaemonVersion(), active, ...scanned])) {
      if (!ver || !parseReleaseVersion(ver)) continue;
      const entry = managedSlotEntryPath(root, ver);
      const cliDir = path.dirname(entry);
      const dirs = [path.join(slotsDir, ver), path.dirname(cliDir), cliDir];
      if (dirs.every(isDir) && isRealNonShimCliFile(entry)) return entry;
    }
  }
  return null;
}
export function deriveGlobalNpmCliCandidates(
  execPath = process.execPath, platform = process.platform, env: NodeJS.ProcessEnv = process.env,
): string[] {
  const api = pathApiFor(platform);
  const isWin = platform === "win32";
  const tail = ["node_modules", "@alook", "daemon", "dist", "cli", "index.js"] as const;
  const appData = isWin ? readEnvCaseInsensitive(env, "APPDATA")?.trim() : "";
  const sib = execPath ? api.resolve(api.dirname(execPath), ...(isWin ? [] : ["..", "lib"]), ...tail) : "";
  const cands = [sib, appData ? api.resolve(appData, "npm", ...tail) : ""];
  return [...new Set(cands.filter((c) => Boolean(c) && !isAlookBinShimPath(c)))];
}
export function deriveCliFallbackCandidates(cliPath: string, platform = process.platform): string[] {
  if (!cliPath || isAlookBinShimPath(cliPath)) return [];
  const idx = cliPath.replaceAll("\\", "/").toLowerCase().indexOf("/node_modules/");
  if (idx === -1) return [];
  const cand = pathApiFor(platform).join(cliPath.slice(0, idx + 13), "@alook", "daemon", "dist", "cli", "index.js");
  return cand !== cliPath && !isAlookBinShimPath(cand) ? [cand] : [];
}
export function resolveAlookCliPathWithFallback(primary?: string | null, opts?: ResolveAgentCliOptions): string | null {
  const current = primary ?? resolveAlookCliPath();
  if (current && isRealNonShimCliFile(current)) return current;
  const platform = opts?.platform ?? process.platform;
  const step4 = () =>
    deriveGlobalNpmCliCandidates(opts?.execPath ?? process.execPath, platform, opts?.env).find(isRealNonShimCliFile);
  return (current ? deriveCliFallbackCandidates(current, platform).find(isRealNonShimCliFile) : null)
    ?? resolveManagedSlotCliPath(opts) ?? step4() ?? null;
}
export function refreshWorkspaceCliLink(workdir: string, cliPath: string, platform = process.platform): boolean {
  if (!workdir || !isDir(workdir) || !isRealNonShimCliFile(cliPath)) return false;
  const stateDir = path.join(workdir, ".alook");
  const proxyConfigPath = path.join(stateDir, "proxy-config.json");
  const opts = lstatOrNull(proxyConfigPath)?.isFile() ? { proxyConfigPath, envPrefix: "ALOOK" } : undefined;
  try {
    writeCliLink(stateDir, "alook", cliPath, platform, opts);
    return true;
  } catch { return false; }
}

export interface RuntimeInfo {
  id: RuntimeId;
  status: "healthy" | "unhealthy";
  version?: string;
  /** Short reason code when unhealthy — e.g. "version_probe_failed", "ENOENT". */
  lastError?: string;
  /** ISO-8601 timestamp of the last transition to unhealthy. */
  lastErrorAt?: string;
  reasoning?: RuntimeReasoningCatalog;
  installMethod?: BackendInstallMethod;
  updateCapability?: BackendUpdateCapability;
}

export interface RuntimeDiscoveryMetrics {
  discoveryTotalMs: number;
  healthyCount: number;
  slowestProbeId: RuntimeId | "none";
  slowestProbeMs: number;
}

const DETECT_RUNTIMES_CONCURRENCY = 5;

async function probeSingleRuntime(id: RuntimeId, nowIso: string): Promise<{ info: RuntimeInfo; elapsedMs: number }> {
  const startedAt = performance.now();
  try {
    const driver = getDriver(id);
    const probe = await driver.probe();
    const elapsedMs = Math.max(0, Math.round(performance.now() - startedAt));
    if (probe.status === "healthy") {
      return {
        info: {
          id,
          status: "healthy",
          version: probe.version,
          reasoning: probe.reasoning,
          ...(probe.installMethod !== undefined ? { installMethod: probe.installMethod } : {}),
          ...(probe.updateCapability !== undefined ? { updateCapability: probe.updateCapability } : {}),
        },
        elapsedMs,
      };
    }
    return {
      info: {
        id,
        status: "unhealthy",
        lastError: probe.error.code ?? "probe_failed",
        lastErrorAt: nowIso,
        ...(probe.installMethod !== undefined ? { installMethod: probe.installMethod } : {}),
        ...(probe.updateCapability !== undefined ? { updateCapability: probe.updateCapability } : {}),
      },
      elapsedMs,
    };
  } catch (err) {
    return {
      info: {
        id,
        status: "unhealthy",
        lastError: (err as { code?: string } | undefined)?.code ?? "probe_threw",
        lastErrorAt: nowIso,
      },
      elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
    };
  }
}

async function detectRuntimesWithMetrics(): Promise<{
  runtimes: RuntimeInfo[];
  metrics: RuntimeDiscoveryMetrics;
}> {
  const ids = listRuntimeIds();
  const results = new Array<RuntimeInfo>(ids.length);
  const probeDurations = new Array<number>(ids.length).fill(0);
  const nowIso = new Date().toISOString();
  const totalStart = performance.now();
  let nextIndex = 0;

  const workerCount = Math.min(DETECT_RUNTIMES_CONCURRENCY, ids.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < ids.length) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        const { info, elapsedMs } = await probeSingleRuntime(ids[currentIndex]!, nowIso);
        results[currentIndex] = info;
        probeDurations[currentIndex] = elapsedMs;
      }
    }),
  );

  const discoveryTotalMs = Math.max(0, Math.round(performance.now() - totalStart));
  let healthyCount = 0;
  let slowestProbeId: RuntimeId | "none" = "none";
  let slowestProbeMs = -1;
  for (let i = 0; i < results.length; i += 1) {
    const info = results[i]!;
    if (info.status === "healthy") healthyCount += 1;
    const ms = probeDurations[i] ?? 0;
    if (ms > slowestProbeMs) {
      slowestProbeMs = ms;
      slowestProbeId = info.id;
    }
  }

  return {
    runtimes: results,
    metrics: {
      discoveryTotalMs,
      healthyCount,
      slowestProbeId,
      slowestProbeMs: Math.max(0, slowestProbeMs),
    },
  };
}

export async function detectRuntimes(options?: {
  onMetrics?: (metrics: RuntimeDiscoveryMetrics) => void;
}): Promise<RuntimeInfo[]> {
  const { runtimes, metrics } = await detectRuntimesWithMetrics();
  options?.onMetrics?.(metrics);
  return runtimes;
}

export async function discoverModelsForRuntime(
  runtimeId: string,
  resolveAccountEnv?: ResolveAccountEnvFn,
  options?: {
    platform?: NodeJS.Platform;
    baseEnv?: NodeJS.ProcessEnv;
    detectSystemProxy?: () => Promise<Record<string, string>>;
  },
): ReturnType<AgentBackend["discoverModels"]> {
  const driver = getDriver(runtimeId);
  if (!resolveAccountEnv) return driver.discoverModels();
  let patch;
  try {
    patch = resolveAccountEnv(
      driver.id,
      options?.baseEnv !== undefined ? { baseEnv: options.baseEnv } : undefined,
    );
  } catch (err) {
    if (err instanceof AccountStoreError) {
      return {
        status: "unhealthy",
        error: { category: "configuration", code: err.code, message: err.message, retryable: false },
        capabilities: driver.capabilities,
      };
    }
    throw err;
  }
  const env = applyAccountEnvToBase(sanitizeChildEnv(options?.baseEnv ?? process.env), patch);
  await injectSystemProxyEnv(env, options?.platform ?? process.platform, {
    detect: options?.detectSystemProxy,
    mirrorSocksToHttp: driver.id === "agy",
  });
  return driver.discoverModels({ env });
}

export async function getAvailableRuntimes(): Promise<RuntimeId[]> {
  const all = await detectRuntimes();
  return all.filter((r) => r.status === "healthy").map((r) => r.id);
}
