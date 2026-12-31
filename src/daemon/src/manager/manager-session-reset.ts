import { randomUUID } from "node:crypto";
import type { AgentMsg } from "./manager-policy.js";
import type { ManagerRuntimeHost } from "./manager-context.js";
import { MEMORY_MAINTENANCE_PROMPT } from "./memory-maintenance-prompt.js";
import { clearAccountRolloverTimer } from "./manager-runtime-config.js";
import { notifyMainSessionBoundary } from "./manager-trace-recorder.js";
import type { ActiveSpawnState, DaemonAgentSession } from "./manager-trace-types.js";
import type { RuntimeConfig } from "../runtime-config.js";
import type { SystemEntryType } from "../timeline/types.js";

export interface ForgetSessionStateOptions {
  readonly timelineMode:
    | {
        readonly kind: "barrier";
        readonly barrierType: SystemEntryType;
        readonly forgottenSessionId?: string;
        readonly pendingIdleResetEvent?: { readonly eventId: string; readonly occurredAt: string };
      }
    | { readonly kind: "fence_only" }
    | { readonly kind: "already_persisted" };
  readonly dispatchReset?: boolean;
  readonly preserveMaintenance?: boolean;
  readonly notifyBoundary?: { readonly preservePending: boolean } | false;
  readonly capturedOwner?: ActiveSpawnState;
}

const FENCE_ROLLOVER_OPTS: ForgetSessionStateOptions = {
  timelineMode: { kind: "fence_only" },
  notifyBoundary: { preservePending: true },
};

/** Single source of truth for forgetting an agent's persisted + in-memory session binding. */
export function forgetAgentSessionState(
  host: ManagerRuntimeHost,
  agentId: string,
  options: ForgetSessionStateOptions,
): boolean {
  const workload = host.workloads.get(agentId);
  const isClone = workload?.kind === "clone";
  if (isClone) {
    workload.clearResumeSession?.();
    host.resumeSessions.delete(agentId);
    host.liveSessions.delete(agentId);
  } else if (options.timelineMode.kind === "barrier") {
    const { barrierType, forgottenSessionId, pendingIdleResetEvent } = options.timelineMode;
    const persisted = pendingIdleResetEvent
      ? host.forgetSessionSources(agentId, barrierType, forgottenSessionId, pendingIdleResetEvent)
      : host.forgetSessionSources(agentId, barrierType, forgottenSessionId);
    if (!persisted) return false;
  } else {
    if (options.timelineMode.kind === "fence_only") host.opts.timeline?.fenceSession(agentId);
    host.resumeSessions.delete(agentId);
    host.liveSessions.delete(agentId);
  }
  if (options.dispatchReset !== false) {
    host.dispatch(
      { type: "reset_session", agentId, ...(options.preserveMaintenance ? { preserveMaintenance: true } : {}) },
      options.capturedOwner,
    );
  }
  if (options.notifyBoundary !== false) {
    void notifyMainSessionBoundary(host, agentId, {
      boundary: {
        preservePending: options.notifyBoundary?.preservePending ?? true,
        sessionForgotten: true,
      },
    });
  }
  return true;
}

export async function stopOrDeliverFreshSession(
  host: ManagerRuntimeHost,
  agentId: string,
  opts: {
    abortCause: "reset" | "nap" | "model_switch";
    rewakeMsg?: AgentMsg;
    discardEvents?: boolean;
    terminationSemantics?: "idle_stop";
    awaitStop: boolean;
    onIdleSpawnError: (err: unknown) => void;
  },
): Promise<void> {
  host.abortCurrentTurn(agentId, opts.abortCause);
  host.markResetting(agentId);
  const previousOwner = host.activeSpawnState.get(agentId);
  if (previousOwner) {
    if (opts.discardEvents !== false) previousOwner.discardEvents = true;
    if (opts.terminationSemantics) {
      previousOwner.suppressExitLog = true;
      previousOwner.terminationSemantics = opts.terminationSemantics;
    }
  }
  if (host.state.agents[agentId]?.status === "idle") {
    if (!opts.rewakeMsg) {
      host.dispatch({ type: "exit", agentId });
      return;
    }
    try {
      host.deliver(agentId, opts.rewakeMsg);
    } catch (err) {
      opts.onIdleSpawnError(err);
    }
    return;
  }
  if (opts.rewakeMsg) host.enqueueRewake(agentId, opts.rewakeMsg);
  const previousSession = previousOwner?.session ?? host.sessions.get(agentId);
  const previousLifecycle = previousSession ? host.sessionLifecycles.get(previousSession) : undefined;
  const stopPromise = opts.terminationSemantics
    ? host.stop(agentId, {
        ...(previousSession ? { expectedSession: previousSession } : {}),
        skipTeardown: true,
        terminationSemantics: opts.terminationSemantics,
      })
    : host.stop(agentId, { skipTeardown: true });
  if (!opts.awaitStop) {
    void stopPromise.catch(() => {});
    return;
  }
  await stopPromise;
  if (!opts.rewakeMsg && previousSession) {
    await (previousLifecycle?.done ?? previousSession.closed).catch(() => {});
  }
}

interface MaintenanceWakeResetRequest {
  readonly kind: "maintenance_wake";
  readonly agentId: string;
  readonly expectedSessionId: string;
  readonly reason?: "daily";
}

interface HardResetRequest {
  readonly kind: "hard_reset";
  readonly agentId: string;
  readonly runtimeConfig: RuntimeConfig;
  readonly launchId: string;
  readonly rewakePrompt?: string;
  readonly barrierType?: "reset_session" | "nap";
  readonly onResetPersisted?: () => void;
}

export type SessionResetRequest =
  | MaintenanceWakeResetRequest
  | HardResetRequest
  | { readonly kind: "account_rollover"; readonly agentId: string; readonly session?: DaemonAgentSession };

/** Unified session-reset entrypoint for maintenance-wake, hard reset, and account rollover. */
export async function executeSessionReset(
  host: ManagerRuntimeHost,
  request: SessionResetRequest,
): Promise<void> {
  if (request.kind === "maintenance_wake") {
    const { agentId, expectedSessionId, reason } = request;
    const agent = host.state.agents[agentId];
    if (
      !agent || agent.sessionId !== expectedSessionId || agent.resetting
      || (reason !== "daily" && agent.idleSince === null)
      || (host.opts.canRunBackgroundWake && !host.opts.canRunBackgroundWake(agentId, "maintain_idle_memory"))
    ) {
      host.dispatch({ type: "memory_maintenance_aborted", agentId });
      return;
    }
    const forgotten = forgetAgentSessionState(host, agentId, {
      timelineMode: { kind: "barrier", barrierType: "reset_session", forgottenSessionId: expectedSessionId },
      preserveMaintenance: true,
      notifyBoundary: { preservePending: true },
    });
    if (!forgotten) {
      host.log.error("resume control transition failed; maintenance wake aborted", { agentId });
      const msg = "Maintenance wake reset aborted because resume control could not be persisted";
      host.emitErrorAudit(agentId, "reset", "resume_control_update_failed", msg);
      host.dispatch({ type: "memory_maintenance_aborted", agentId, block: true });
      return;
    }
    const rewakeMsg: AgentMsg = {
      id: `${agentId}:memory-maintenance:${randomUUID()}`,
      text: MEMORY_MAINTENANCE_PROMPT,
      memoryMaintenance: true,
    };
    await stopOrDeliverFreshSession(host, agentId, {
      abortCause: "reset",
      rewakeMsg,
      terminationSemantics: "idle_stop",
      awaitStop: false,
      onIdleSpawnError: (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        host.log.error("maintenance wake idle-branch spawn threw synchronously", { agentId, err: msg });
        host.dispatch({ type: "exit", agentId });
        host.dispatch({ type: "memory_maintenance_aborted", agentId, block: true });
      },
    });
    return;
  }

  if (request.kind === "account_rollover") {
    const { agentId, session } = request;
    if (!session) {
      forgetAgentSessionState(host, agentId, FENCE_ROLLOVER_OPTS);
      return;
    }
    if (host.sessions.get(agentId) !== session) return;
    clearAccountRolloverTimer(host, agentId);
    host.markResetting(agentId);
    const owner = host.activeSpawnState.get(agentId);
    if (owner) owner.discardEvents = true;
    forgetAgentSessionState(host, agentId, FENCE_ROLLOVER_OPTS);
    const workload = host.workloads.get(agentId);
    const isClone = workload?.kind === "clone";
    await notifyMainSessionBoundary(host, agentId, { teardown: "runtime_config" });
    await host.stop(agentId, { expectedSession: session, skipTeardown: true, terminationSemantics: "idle_stop" });
    if (isClone && !host.shuttingDown && host.state.agents[agentId]?.status === "idle") {
      workload.callbacks?.onIdleSettled?.();
    }
    return;
  }

  if (host.shuttingDown) throw new Error("Agent manager is shutting down");
  const { agentId, runtimeConfig, launchId, rewakePrompt, onResetPersisted } = request;
  const barrierType = request.barrierType ?? "reset_session";
  const abortCause = barrierType === "nap" ? "nap" : "reset";
  const forgot = forgetAgentSessionState(host, agentId, {
    timelineMode: { kind: "barrier", barrierType },
    notifyBoundary: false,
  });
  if (!forgot) {
    host.log.error("resume control transition failed; reset aborted", { agentId, barrierType });
    const msg = "Reset aborted because resume control could not be persisted";
    host.emitErrorAudit(agentId, "reset", "resume_control_update_failed", msg);
    throw new Error(msg);
  }
  onResetPersisted?.();
  if (host.opts.onAgentTeardown) {
    await Promise.resolve(host.opts.onAgentTeardown(agentId, abortCause)).catch(() => {});
  }
  host.opts.onSessionBoundaryReset?.(agentId, { preservePending: rewakePrompt === undefined, sessionForgotten: true });
  host.register(agentId, { runtimeConfig, launchId, applyRuntimeConfig: false });
  const rewakeMsg = rewakePrompt !== undefined
    ? { id: `${launchId}:${abortCause}:rewake`, text: rewakePrompt }
    : undefined;
  await stopOrDeliverFreshSession(host, agentId, {
    abortCause,
    ...(rewakeMsg ? { rewakeMsg } : {}),
    awaitStop: true,
    onIdleSpawnError: (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      host.log.error("agent reset idle-branch spawn threw synchronously", { agentId, err: msg });
      host.dispatch({ type: "exit", agentId });
      throw err;
    },
  });
}
