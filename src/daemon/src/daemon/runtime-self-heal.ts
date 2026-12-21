import type { BackendCapabilities, BackendProbe } from "@alook/agent-driver";
import { refreshProcessPathFromShell } from "../cli/shell-environment.js";
import { getDriver, listRuntimeIds, type RuntimeId } from "../drivers/index.js";
import type { Logger } from "../logger.js";
import type { HostReadyRuntime } from "../server/contract.js";

const DEFAULT_RUNTIME_SELF_HEAL_COOLDOWN_MS = 20_000;

export interface RuntimeSelfHealOptions {
  isRuntimeHealthy: (id: string) => boolean;
  applyRuntimeProbe: (runtime: HostReadyRuntime, options?: { forceResend?: boolean }) => boolean;
  refreshPath?: () => Promise<boolean>;
  probeRuntime?: (id: RuntimeId) => Promise<BackendProbe<BackendCapabilities>>;
  cooldownMs?: number;
  now?: () => number;
  stopSignal?: AbortSignal;
  logger?: Pick<Logger, "info" | "warn">;
}

export function createRuntimeSelfHeal(opts: RuntimeSelfHealOptions): (runtimeId: string) => Promise<boolean> {
  const knownRuntimes = new Set<string>(listRuntimeIds());
  const cooldownMs = opts.cooldownMs ?? DEFAULT_RUNTIME_SELF_HEAL_COOLDOWN_MS;
  const now = opts.now ?? Date.now;
  const probeRuntime = opts.probeRuntime ?? ((id: RuntimeId) => getDriver(id).probe());
  const refreshPath = opts.refreshPath ?? (() => (
    process.env.NODE_ENV === "test"
      ? Promise.resolve(false)
      : refreshProcessPathFromShell()
  ));

  const inFlight = new Map<string, Promise<boolean>>();
  const negativeCooldowns = new Map<string, number>();
  let inFlightPathRefresh: Promise<boolean> | null = null;

  const refreshPathSingleFlight = (): Promise<boolean> => {
    if (inFlightPathRefresh) return inFlightPathRefresh;
    const pending = Promise.resolve()
      .then(() => refreshPath())
      .catch(() => false)
      .finally(() => {
        if (inFlightPathRefresh === pending) inFlightPathRefresh = null;
      });
    inFlightPathRefresh = pending;
    return pending;
  };

  return async (runtimeId: string): Promise<boolean> => {
    if (opts.stopSignal?.aborted) return false;
    if (opts.isRuntimeHealthy(runtimeId)) return true;
    if (!knownRuntimes.has(runtimeId)) return false;

    const existing = inFlight.get(runtimeId);
    if (existing) return existing;

    const lastFailedAt = negativeCooldowns.get(runtimeId);
    if (lastFailedAt !== undefined && now() - lastFailedAt < cooldownMs) {
      return false;
    }

    const task = (async (): Promise<boolean> => {
      try {
        await refreshPathSingleFlight();
        if (opts.stopSignal?.aborted) return false;

        const probe = await probeRuntime(runtimeId as RuntimeId);
        if (opts.stopSignal?.aborted) return false;

        if (probe.status === "healthy") {
          negativeCooldowns.delete(runtimeId);
          opts.applyRuntimeProbe(
            {
              id: runtimeId,
              status: "healthy",
              ...(probe.version !== undefined ? { version: probe.version } : {}),
              ...(probe.reasoning !== undefined ? { reasoning: probe.reasoning } : {}),
              ...(probe.installMethod !== undefined ? { installMethod: probe.installMethod } : {}),
              ...(probe.updateCapability !== undefined ? { updateCapability: probe.updateCapability } : {}),
            },
            { forceResend: true },
          );
          opts.logger?.info("runtime self-healed on demand", {
            runtimeId,
            ...(probe.version ? { version: probe.version } : {}),
          });
          return true;
        }

        negativeCooldowns.set(runtimeId, now());
        return false;
      } catch {
        negativeCooldowns.set(runtimeId, now());
        return false;
      }
    })().finally(() => {
      if (inFlight.get(runtimeId) === task) inFlight.delete(runtimeId);
    });

    inFlight.set(runtimeId, task);
    return task;
  };
}
