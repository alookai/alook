
import * as path from "path";
import * as fs from "fs";
import { fileURLToPath } from "url";
import { getDriver, listRuntimeIds, type AgentBackend, type RuntimeId } from "./drivers/index.js";
import type {
  BackendInstallMethod,
  BackendUpdateCapability,
  RuntimeReasoningCatalog,
} from "@alook/agent-driver";
import { sanitizeChildEnv } from "@alook/shared/child-env";
import { applyAccountEnvToBase } from "./accounts/account-env.js";
import { AccountStoreError, type ResolveAccountEnvFn } from "./accounts/account-store.js";
import { injectSystemProxyEnv } from "./daemon/system-proxy.js";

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

export function deriveCliFallbackCandidates(cliPath: string): string[] {
  if (!cliPath) return [];
  const normalized = cliPath.split(path.sep).join("/");
  const marker = "/node_modules/";
  const idx = normalized.indexOf(marker);
  if (idx === -1) return [];

  const globalRoot = cliPath.slice(0, idx + marker.length - 1);
  const tail = path.join("dist", "cli", "index.js");
  return [
    path.join(globalRoot, "@alook", "daemon", tail),
  ].filter((candidate) => candidate !== cliPath);
}

export function resolveAlookCliPathWithFallback(primary?: string | null): string | null {
  const resolved = primary ?? resolveAlookCliPath();
  if (resolved && fs.existsSync(resolved)) return resolved;

  if (resolved) {
    const fallbacks = deriveCliFallbackCandidates(resolved);
    for (const fallback of fallbacks) {
      if (fs.existsSync(fallback)) return fallback;
    }
  }

  return resolved;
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
