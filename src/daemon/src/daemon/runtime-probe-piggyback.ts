import type { BackendCapabilities, BackendProbe, BuiltinBackendId } from "@alook/agent-driver";
import { BUILTIN_BACKEND_IDS } from "@alook/agent-driver";
import {
  captureBuiltinBackendBinaryFingerprint,
  computeBinaryFingerprint,
  isLightweightProbeableBackend,
  probeBuiltinBackendLightweightAsync,
  type BinaryFingerprintSnapshot,
  type BinaryProbeFs,
} from "@alook/agent-driver/host";
import type { HostReadyRuntime } from "@alook/shared/community-cli-contract";
import type { Logger } from "../logger.js";

export const DEFAULT_PIGGYBACK_MACHINE_COOLDOWN_MS = 5 * 60_000;
export const DEFAULT_PIGGYBACK_LAUNCH_COOLDOWN_MS = 60_000;
export const DEFAULT_PIGGYBACK_RECONNECT_COOLDOWN_MS = 10_000;

const RUNTIME_VERSION_MAX = 64;
const DEFINITIVE_UNHEALTHY_CODES = new Set([
  "not_found", "not_on_path", "not_installed", "sdk_not_installed",
  "unsupported_opencode_cli_version", "ENOENT", "EACCES", "ENOEXEC", "EPERM",
]);
const MISSING_BINARY_CODES = new Set(["not_found", "not_on_path", "not_installed", "sdk_not_installed", "ENOENT"]);
const ACP_GATED_RUNTIMES = new Set<BuiltinBackendId>(["agy", "grok"]);

function normalizeRuntimeId(value: string): BuiltinBackendId | null {
  const canonical = value === "codex" ? "codex-cli" : value;
  return (BUILTIN_BACKEND_IDS as readonly string[]).includes(canonical) ? (canonical as BuiltinBackendId) : null;
}

function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    const handle = setTimeout(resolve, 0);
    handle.unref?.();
  });
}

export interface RuntimeProbePiggybackDeps {
  readonly listRuntimeIds: () => readonly string[];
  readonly getKnownRuntime?: (runtimeId: string) => HostReadyRuntime | undefined;
  readonly applyRuntimeProbe: (runtime: HostReadyRuntime) => boolean;
  readonly isRuntimeUpdating?: (runtimeId: string) => boolean;
  readonly probeRuntime?: (runtimeId: BuiltinBackendId) => Promise<BackendProbe<BackendCapabilities>>;
  readonly resolveBinaryPath?: (runtimeId: BuiltinBackendId) => string | null;
  readonly fs?: BinaryProbeFs;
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
 * Delegates all binary lookup, fingerprinting, async probing, compatibility, and provenance
 * to `@alook/agent-driver/host`. Zero timers, zero manual refresh endpoints, diff-only `ready`.
 */
export class RuntimeProbePiggyback {
  private readonly fingerprints = new Map<string, BinaryFingerprintSnapshot>();
  private readonly lastLaunchProbeAt = new Map<string, number>();
  private readonly inFlightByRuntime = new Map<string, Promise<void>>();
  private inFlightMachineRefresh: Promise<void> | null = null;
  private lastDiscoverRefreshAt = -Infinity;
  private lastReconnectRefreshAt = -Infinity;

  constructor(private readonly deps: RuntimeProbePiggybackDeps) {}

  private captureSnapshot(runtimeId: BuiltinBackendId): BinaryFingerprintSnapshot {
    return captureBuiltinBackendBinaryFingerprint(runtimeId, {
      ...(this.deps.resolveBinaryPath ? { execPath: this.deps.resolveBinaryPath(runtimeId) } : {}),
      platform: this.deps.platform,
      env: this.deps.env,
      homeDir: this.deps.homeDir,
      fs: this.deps.fs,
    });
  }

  seedBaselines(): void {
    try {
      for (const id of this.deps.listRuntimeIds()) {
        const canonical = normalizeRuntimeId(id);
        if (canonical && isLightweightProbeableBackend(canonical)) {
          this.fingerprints.set(canonical, this.captureSnapshot(canonical));
        }
      }
    } catch { /* never disrupt startup */ }
  }

  recordRuntimeUpdated(runtimeId: string): void {
    try {
      const canonical = normalizeRuntimeId(runtimeId);
      if (canonical && isLightweightProbeableBackend(canonical)) {
        this.fingerprints.set(canonical, this.captureSnapshot(canonical));
      }
    } catch { /* ignore fs errors */ }
  }

  onSessionLaunch(runtimeId: string): Promise<void> | void {
    try {
      if (this.deps.isStopping?.()) return;
      const canonical = normalizeRuntimeId(runtimeId);
      if (!canonical || !isLightweightProbeableBackend(canonical) || this.deps.isRuntimeUpdating?.(canonical)) return;

      const existing = this.fingerprints.get(canonical);
      if (!existing) {
        this.fingerprints.set(canonical, this.captureSnapshot(canonical));
        return;
      }

      let currentFp = computeBinaryFingerprint(existing.execPath, existing.shimTargetPath, this.deps.fs);
      if (currentFp === "missing") currentFp = this.captureSnapshot(canonical).fingerprint;
      if (currentFp === existing.fingerprint) return;

      const nowMs = (this.deps.now ?? Date.now)();
      const cooldownMs = this.deps.launchCooldownMs ?? DEFAULT_PIGGYBACK_LAUNCH_COOLDOWN_MS;
      if (nowMs - (this.lastLaunchProbeAt.get(canonical) ?? -Infinity) < cooldownMs) return;

      this.lastLaunchProbeAt.set(canonical, nowMs);
      return this.scheduleSingleRuntimeProbe(canonical);
    } catch {
      return;
    }
  }

  onDiscoverModels(): Promise<void> { return this.triggerMachineRefresh("discover"); }
  onReconnect(): Promise<void> { return this.triggerMachineRefresh("reconnect"); }

  private triggerMachineRefresh(trigger: "discover" | "reconnect"): Promise<void> {
    try {
      if (this.deps.isStopping?.()) return Promise.resolve();
      const nowMs = (this.deps.now ?? Date.now)();
      const cooldownMs = trigger === "discover"
        ? (this.deps.machineRefreshCooldownMs ?? DEFAULT_PIGGYBACK_MACHINE_COOLDOWN_MS)
        : (this.deps.reconnectCooldownMs ?? DEFAULT_PIGGYBACK_RECONNECT_COOLDOWN_MS);
      const lastAt = trigger === "discover" ? this.lastDiscoverRefreshAt : this.lastReconnectRefreshAt;
      if (nowMs - lastAt < cooldownMs) return Promise.resolve();
      if (trigger === "discover") this.lastDiscoverRefreshAt = nowMs;
      else this.lastReconnectRefreshAt = nowMs;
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
      if (this.inFlightByRuntime.get(runtimeId) === pending) this.inFlightByRuntime.delete(runtimeId);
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
          if (!canonical || !isLightweightProbeableBackend(canonical) || this.deps.isRuntimeUpdating?.(canonical)) continue;
          await this.scheduleSingleRuntimeProbe(canonical);
          await yieldMacrotask();
        }
      } catch (error) {
        this.deps.logger?.warn("piggyback machine runtime refresh failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })().finally(() => {
      if (this.inFlightMachineRefresh === pending) this.inFlightMachineRefresh = null;
    });
    this.inFlightMachineRefresh = pending;
    return pending;
  }

  private async executeSingleRuntimeProbe(runtimeId: BuiltinBackendId): Promise<void> {
    if (this.deps.isStopping?.() || this.deps.isRuntimeUpdating?.(runtimeId)) return;

    const existing = this.deps.getKnownRuntime?.(runtimeId);
    const preProbe = this.captureSnapshot(runtimeId);
    const isUnhealthyMissing =
      existing?.status === "unhealthy" && (!existing.lastError || MISSING_BINARY_CODES.has(existing.lastError));

    if (!this.deps.probeRuntime && runtimeId !== "pi" && !preProbe.execPath && isUnhealthyMissing) {
      this.fingerprints.set(runtimeId, preProbe);
      return;
    }

    const probe = this.deps.probeRuntime
      ? await this.deps.probeRuntime(runtimeId)
      : await probeBuiltinBackendLightweightAsync(runtimeId, {
          execPath: preProbe.execPath,
          shimTargetPath: preProbe.shimTargetPath,
          platform: this.deps.platform,
          env: this.deps.env,
          homeDir: this.deps.homeDir,
          stopSignal: this.deps.stopSignal,
          fs: this.deps.fs,
        });
    if (this.deps.isStopping?.() || this.deps.isRuntimeUpdating?.(runtimeId)) return;

    let nextRuntime: HostReadyRuntime;
    if (probe.status === "healthy") {
      if (
        existing?.status === "unhealthy"
        && (ACP_GATED_RUNTIMES.has(runtimeId)
          || (existing.lastError !== undefined && !DEFINITIVE_UNHEALTHY_CODES.has(existing.lastError)))
      ) {
        this.fingerprints.set(runtimeId, preProbe);
        return;
      }
      const version = probe.version?.trim().slice(0, RUNTIME_VERSION_MAX) || undefined;
      nextRuntime = {
        id: runtimeId,
        status: "healthy",
        ...(version ? { version } : {}),
        ...(probe.installMethod !== undefined ? { installMethod: probe.installMethod } : {}),
        ...(probe.updateCapability !== undefined ? { updateCapability: probe.updateCapability } : {}),
      };
    } else {
      const errorCode = probe.error.code ?? "probe_failed";
      if (!DEFINITIVE_UNHEALTHY_CODES.has(errorCode)) {
        this.deps.logger?.warn("piggyback runtime probe transient failure; keeping current state", { runtimeId, code: errorCode });
        return;
      }
      if (isUnhealthyMissing && MISSING_BINARY_CODES.has(errorCode)) {
        this.fingerprints.set(runtimeId, preProbe);
        return;
      }
      nextRuntime = {
        id: runtimeId,
        status: "unhealthy",
        lastError: errorCode,
        lastErrorAt: new Date((this.deps.now ?? Date.now)()).toISOString(),
        ...(probe.installMethod !== undefined ? { installMethod: probe.installMethod } : {}),
        ...(probe.updateCapability !== undefined ? { updateCapability: probe.updateCapability } : {}),
      };
    }

    const changed = this.deps.applyRuntimeProbe(nextRuntime);
    this.fingerprints.set(runtimeId, preProbe);
    if (changed) {
      this.deps.logger?.info("piggyback runtime probe detected change", {
        runtimeId,
        status: nextRuntime.status,
        ...(nextRuntime.version ? { version: nextRuntime.version } : {}),
        ...(nextRuntime.lastError ? { lastError: nextRuntime.lastError } : {}),
      });
    }
  }
}
