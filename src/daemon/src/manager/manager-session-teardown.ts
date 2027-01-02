import type { AgentMessage, AgentSessionResult, BuiltinBackendId } from "@alook/agent-driver";
import type { TurnEndReason } from "@alook/shared";
import { isPoolRateLimitError } from "../accounts/account-autoswitch.js";
import { sanitizeExitErrorCode } from "../telemetry/native-analytics.js";
import type { AgentMsg, ManagerEvent } from "./manager-policy.js";
import type { ManagerRuntimeHost } from "./manager-context.js";
import { AGENT_CLI_MISSING_CODE } from "../discovery.js";
import { abortUnreadForAccountRollover, guardWarmCliDelivery } from "./manager-delivery-pipeline.js";
import {
  emitWorkloadRuntimeError,
  emitWorkloadTurnEnded,
  notifyMainSessionBoundary,
} from "./manager-trace-recorder.js";
import {
  clearActiveSpawnMaps,
  extractStrippedInboxUnread,
  releaseSpawnOwnerResources,
} from "./manager-runtime-config.js";
import { forgetAgentSessionState } from "./manager-session-reset.js";
import {
  SESSION_STOP_GRACE_MS,
  type ActiveSpawnState,
  type DeliveryBatchPreparer,
  type ManagedEvent,
} from "./manager-trace-types.js";

const ALLOWED_SPAWN_STAGES = new Set(["supervisor_powershell", "target_binary", "cwd"]);
const SPAWN_ERRNO_RE = /^[A-Z0-9_]{1,32}$/;

function extractSpawnDiagnostics(details: unknown): { spawnStage?: string; errno?: string } {
  if (!details || typeof details !== "object" || Array.isArray(details)) return {};
  const record = details as Record<string, unknown>;
  const rawStage = typeof record.spawnStage === "string" ? record.spawnStage : undefined;
  const spawnStage = rawStage && ALLOWED_SPAWN_STAGES.has(rawStage) ? rawStage : undefined;
  const rawErrno = typeof record.errno === "string" ? record.errno.trim().toUpperCase() : undefined;
  const errno = rawErrno && SPAWN_ERRNO_RE.test(rawErrno) ? rawErrno : undefined;
  return {
    ...(spawnStage ? { spawnStage } : {}),
    ...(errno ? { errno } : {}),
  };
}

function formatSpawnTelemetryErrorCode(reason: string, spawnStage?: string, errno?: string): string {
  if (!spawnStage || (reason !== "failed_to_start" && reason !== "enoent" && reason !== "eacces")) return reason;
  const slug = errno ? `spawn.${spawnStage}.${errno.toLowerCase()}` : `spawn.${spawnStage}`;
  return slug.length <= 48 ? slug : `spawn.${spawnStage}`;
}

export interface SessionLifecycleHandlers {
  reportSpawnFailure: (
    reason: string,
    options?: {
      message?: string;
      scope?: "spawn" | "handshake_timeout";
      details?: unknown;
    },
  ) => void;
  teardown: (result: AgentSessionResult) => void;
  onEvent: (event: ManagedEvent) => void;
  failedOpen: (error: unknown) => void;
  prepareDeliveryBatch: DeliveryBatchPreparer | undefined;
  tryArmResetRequiredRecovery: (reason: string | undefined, message?: string) => boolean;
}

export function createSessionLifecycleHandlers(
  host: ManagerRuntimeHost,
  params: {
    agentId: string;
    driverId: BuiltinBackendId;
    state: ActiveSpawnState;
    first?: AgentMsg & { preparedInput: NonNullable<AgentMsg["preparedInput"]> };
    resumeSessionId?: string;
    canRecoverResetRequired?: boolean;
  },
): SessionLifecycleHandlers {
  const { agentId, driverId, state, first: initialFirst, resumeSessionId, canRecoverResetRequired = false } = params;
  const workload = host.workloads.get(agentId);
  const isClone = workload?.kind === "clone";
  let resetRecovery: "none" | "armed" | "failed" = "none";

  const tryArmResetRequiredRecovery = (reason: string | undefined, message?: string): boolean => {
    if (resetRecovery === "armed") return true;
    if (resetRecovery === "failed") return false;
    if (
      !canRecoverResetRequired
      || resumeSessionId === undefined
      || state.hasEstablished
      || state.hasReportedSpawnFailure
      || reason === "handshake_timeout"
      || state.superseded
      || state.terminationSemantics !== null
      || host.shuttingDown
      || host.activeSpawnState.get(agentId) !== state
    ) {
      return false;
    }
    const refusedCloneFallback =
      isClone
      && reason !== "reset_required"
      && (
        reason === "authentication_required"
        || reason === "incompatible_configuration"
        || reason === AGENT_CLI_MISSING_CODE
        || isPoolRateLimitError(driverId, reason ?? "", message ?? "")
      );
    if (refusedCloneFallback) {
      resetRecovery = "failed";
      return false;
    }
    if (reason !== "reset_required" && !isClone) {
      return false;
    }
    if (isClone) {
      workload.clearResumeSession?.();
    } else {
      const fenced = !host.opts.timeline
        || host.opts.timeline.forgetSession(agentId, "stall_recovery", resumeSessionId);
      if (!fenced) {
        resetRecovery = "failed";
        return false;
      }
    }
    resetRecovery = "armed";
    host.log.warn("stale session rejected with reset_required; retrying once with fresh session", {
      agentId,
      runtime: driverId,
      sessionId: resumeSessionId,
    });
    state.suppressExitLog = true;
    state.hasReportedSpawnFailure = true;
    if (isClone && reason === "reset_required") {
      try {
        host.opts.onRuntimeSpawnFailed?.(driverId, reason);
      } catch {}
    }
    return true;
  };

  const clearHandshakeTimer = () => {
    if (state.handshakeTimer) clearTimeout(state.handshakeTimer);
    state.handshakeTimer = null;
  };

  const reportSpawnFailure = (
    reason: string,
    options?: {
      message?: string;
      scope?: "spawn" | "handshake_timeout";
      details?: unknown;
    },
  ) => {
    if (state.hasEstablished || state.hasReportedSpawnFailure) return;
    state.hasReportedSpawnFailure = true;
    state.spawnFailureReason = reason;
    const { spawnStage, errno } = extractSpawnDiagnostics(options?.details);
    host.closeTurn(state, state.activeSpan, {
      event: "turn_abort",
      abortCause: options?.scope === "handshake_timeout" ? "handshake_timeout" : "spawn_failure",
    });
    host.log.warn("spawn failed", {
      agentId,
      runtime: driverId,
      reason,
      ...(spawnStage ? { spawnStage } : {}),
      ...(errno ? { errno } : {}),
    });
    if (host.activeSpawnState.get(agentId) !== state) return;
    if (isClone && !host.shuttingDown) {
      try {
        workload.callbacks?.onSpawnFailed?.(reason, options?.message);
      } catch {}
    }
    host.opts.onRuntimeSpawnFailed?.(driverId, reason);
    const endReason: TurnEndReason = options?.scope === "handshake_timeout"
      ? "admission_timeout"
      : "abnormal_exit";
    const spawnErrCode = formatSpawnTelemetryErrorCode(reason, spawnStage, errno);
    const durationMs = Math.max(0, host.now() - state.spawnStartedAtMs);
    emitWorkloadTurnEnded(host, agentId, {
      backendId: driverId,
      endReason,
      errorCode: spawnErrCode,
      durationMs,
      emitTurnEnded: !state.turnEndRecorded,
      op: {
        outcome: options?.scope === "handshake_timeout" ? "timeout" : "error",
        spawn: true,
      },
    });
    state.turnEndRecorded = true;
    const auditMessage = options?.message ?? `Launch failed (${reason})`;
    host.emitErrorAudit(
      agentId,
      options?.scope ?? "spawn",
      reason,
      auditMessage,
    );
    if (reason !== "reset_required" && reason !== "incompatible_configuration") {
      const rawDetails = options?.details && typeof options.details === "object"
        ? (options.details as { resetsAt?: unknown }) : undefined;
      const resetsAt = typeof rawDetails?.resetsAt === "string" && rawDetails.resetsAt.length > 0
        ? rawDetails.resetsAt : undefined;
      emitWorkloadRuntimeError(host, agentId, state, {
        backendId: driverId,
        code: reason,
        message: auditMessage,
        resetsAt,
        spawnStage,
        errno,
        notifyTurnFailed: { beforeStart: true },
      });
    }
  };

  const revokeStateVoucher = () => {
    state.revokeLaunchVoucher?.();
    state.revokeLaunchVoucher = undefined;
  };

  const teardown = (result: AgentSessionResult) => {
    clearHandshakeTimer();
    if (state.torndown) return;
    state.torndown = true;
    revokeStateVoucher();
    if (host.activeSpawnState.get(agentId) !== state) {
      if (state.session && host.sessions.get(agentId) === state.session) host.sessions.delete(agentId);
      host.closeTurn(state, state.activeSpan, { event: "turn_abort", abortCause: "physical_exit" });
      return;
    }
    const finalizeTeardownExit = (
      exitFields: Omit<Extract<ManagerEvent, { type: "exit" }>, "type" | "agentId" | "stripInboxUnread" | "nowMs">,
      stripInboxUnread: boolean,
    ) => {
      if (state.sessionInstanceId) {
        host.dispatch({ type: "session_closed", agentId, sessionInstanceId: state.sessionInstanceId }, state);
      }
      releaseSpawnOwnerResources(host, agentId, state);
      if (state.session && host.sessions.get(agentId) === state.session) host.sessions.delete(agentId);
      host.liveSessions.delete(agentId);
      clearActiveSpawnMaps(host, agentId, state);
      const strippedInboxUnread = stripInboxUnread ? extractStrippedInboxUnread(host, agentId) : [];
      try {
        host.dispatch({
          type: "exit",
          agentId,
          ...exitFields,
          stripInboxUnread,
          nowMs: host.now(),
        }, state);
      } finally {
        for (const launchId of strippedInboxUnread) host.notifyUnreadDropped(agentId, launchId, true);
      }
    };
    const failedStart = result.outcome === "failed_to_start";
    const recoveringResetRequired = !host.shuttingDown
      && !state.superseded
      && state.terminationSemantics === null
      && (
        resetRecovery === "armed"
        || (failedStart && tryArmResetRequiredRecovery(result.error.code, result.error.message))
        || (isClone && !state.hasEstablished && tryArmResetRequiredRecovery(
          failedStart ? result.error.code : (state.spawnFailureReason ?? result.outcome),
          failedStart ? result.error.message : undefined,
        ))
      );
    if (recoveringResetRequired) {
      host.closeTurn(state, state.activeSpan, { event: "turn_abort", abortCause: "start_rejected" });
      const first = state.launchMsg ?? initialFirst;
      const unreadHook = first?.id ? state.unreadHooks.get(first.id) : undefined;
      const pendingUnread = first?.id ? state.pendingUnreadMessages.get(first.id) : undefined;
      const unreadLaunchId = unreadHook?.launchId ?? pendingUnread?.unreadLaunchId ?? first?.unreadLaunchId;
      if (first?.id) {
        host.clearCommandHooks(state, first.id);
        host.settlePendingDelivery(state, first.id, "skipped");
      }
      let deferredUnreadRetry: (() => void) | null = null;
      if (first?.includeWakeFooter) {
        if (unreadHook?.onReturned) {
          deferredUnreadRetry = () => {
            try {
              unreadHook.onReturned!(true);
            } catch {}
          };
        } else if (unreadHook?.onRejected) {
          deferredUnreadRetry = () => {
            try {
              unreadHook.onRejected!(true);
            } catch {}
          };
        } else if (isClone) {
          deferredUnreadRetry = () => {
            try {
              workload.callbacks?.onIdleSettled?.();
            } catch {}
          };
        } else {
          host.notifyUnreadDropped(agentId, unreadLaunchId, true);
        }
      } else if (first && !first.ephemeral) {
        host.dispatch({ type: "queue_delivery", agentId, messages: [first] }, state);
      }
      forgetAgentSessionState(host, agentId, {
        timelineMode: { kind: "already_persisted" },
        notifyBoundary: { preservePending: true },
        capturedOwner: state,
      });
      finalizeTeardownExit({
        exitCode: null,
        exitSignal: null,
        abnormal: false,
        spawnFailureReason: null,
        terminationSemantics: null,
        interrupted: false,
      }, true);
      deferredUnreadRetry?.();
      return;
    }
    const requested = "requested" in result && result.requested === true;
    const cleanStop = requested || host.shuttingDown || state.superseded
      || state.terminationSemantics === "owner_request"
      || state.terminationSemantics === "idle_stop"
      || state.terminationSemantics === "lifecycle_reset";
    if (failedStart) {
      reportSpawnFailure(result.error.code || "failed_to_start", {
        message: result.error.message,
        details: result.error.details,
      });
    }
    if (!state.hasEstablished && !failedStart && !cleanStop) reportSpawnFailure("pre_handshake_exit");
    host.closeTurn(state, state.activeSpan, {
      event: "turn_abort",
      abortCause: failedStart ? "spawn_failure" : "physical_exit",
    });
    const exitCode = "exitCode" in result ? result.exitCode ?? null : null;
    const exitSignal = "signal" in result ? result.signal ?? null : null;
    const abnormal = !requested && (exitSignal !== null || (exitCode !== null && exitCode !== 0));
    const interrupted = !isClone
      && !host.shuttingDown && state.hasEstablished && !state.superseded && !state.discardEvents
      && (state.hadActiveTurnAtInterrupt || host.state.agents[agentId]?.turnActive === true)
      && (state.terminationSemantics === "killed_stalled" || (result.outcome === "crashed" && state.terminationSemantics === null));
    if (state.hasEstablished && !state.suppressExitLog) {
      host.logSessionEnded(agentId, "exit");
      if (abnormal) {
        const detail = exitSignal ? `signal ${exitSignal}` : `code ${exitCode}`;
        host.emitErrorAudit(agentId, "exit", "abnormal_exit", `Session ended unexpectedly (${detail})`);
      }
    }
    const hadUnrecordedTurn = !state.turnEndRecorded && (
      state.hadActiveTurnAtInterrupt
      || host.state.agents[agentId]?.turnActive === true
      || state.turnStartedAtMs !== null
    );
    if (hadUnrecordedTurn) {
      state.turnEndRecorded = true;
      const teardownEndReason: TurnEndReason = state.admissionExpired
        ? "admission_timeout"
        : state.terminationSemantics === "killed_stalled"
          ? "stall_timeout"
          : state.terminationSemantics === "lifecycle_reset"
            ? "lifecycle_reset"
            : state.terminationSemantics === "owner_request"
              ? "interrupted"
              : (host.shuttingDown || state.superseded || state.terminationSemantics === "idle_stop"
                  || host.state.agents[agentId]?.resetting === true || (!abnormal && requested))
                ? "lifecycle_reset"
                : "abnormal_exit";
      const durationMs = state.turnStartedAtMs !== null ? Math.max(0, host.now() - state.turnStartedAtMs) : 0;
      const teardownErrCode = teardownEndReason === "abnormal_exit"
        ? sanitizeExitErrorCode(exitSignal, exitCode)
        : teardownEndReason === "stall_timeout" ? (isClone ? "stuck_turn" : "killed_stalled") : undefined;
      const emitOp = !host.shuttingDown && !(state.terminationSemantics === "killed_stalled" && state.admissionExpired);
      const outcome = teardownEndReason === "stall_timeout"
        ? "timeout"
        : teardownEndReason === "interrupted" || teardownEndReason === "lifecycle_reset"
          ? "cancelled"
          : "error";
      emitWorkloadTurnEnded(host, agentId, {
        backendId: driverId,
        endReason: teardownEndReason,
        ...(teardownErrCode ? { errorCode: teardownErrCode } : {}),
        durationMs,
        ...(emitOp
          ? {
              op: {
                outcome,
                ...(outcome === "error" || outcome === "timeout"
                  ? { errorCode: teardownErrCode ?? sanitizeExitErrorCode(exitSignal, exitCode) }
                  : {}),
              },
            }
          : {}),
      });
    }
    const isAbnormalExit = !host.shuttingDown && !state.superseded
      && state.terminationSemantics !== "owner_request"
      && state.terminationSemantics !== "idle_stop"
      && state.terminationSemantics !== "lifecycle_reset";
    const preserveBoundaryReset = result.outcome === "crashed"
      || interrupted
      || (!cleanStop && state.hasEstablished);
    const preEstablishBoundaryReset = !preserveBoundaryReset
      && isAbnormalExit
      && !state.hasEstablished;
    // Single-point post-exit sweep: covers handleFailedCommand, unexpected clean exits,
    // and any clone created during the 2s stop grace window (while preserving active clones
    // when the main bot merely idles to sleep).
    const boundary = preserveBoundaryReset && state.hasEstablished
      ? { preservePending: true }
      : (preserveBoundaryReset || preEstablishBoundaryReset)
        ? {
            preservePending: true,
            ...(state.initialUnreadLaunchId ? { dropLaunchId: state.initialUnreadLaunchId } : {}),
          }
        : undefined;
    const teardownReason = !host.shuttingDown && !state.superseded && state.terminationSemantics !== "idle_stop"
      ? (state.terminationSemantics === "owner_request"
          ? "stop"
          : state.terminationSemantics === "killed_stalled"
            ? "stalled"
            : "crash")
      : undefined;
    void notifyMainSessionBoundary(host, agentId, {
      ...(boundary ? { boundary } : {}),
      ...(teardownReason ? { teardown: teardownReason } : {}),
    });
    const stripInboxUnread = !(isClone && host.state.agents[agentId]?.resetting === true) && (
      state.terminationSemantics === "owner_request"
      || state.terminationSemantics === "lifecycle_reset"
      || host.state.agents[agentId]?.resetting === true
      || preserveBoundaryReset
      || preEstablishBoundaryReset
      || state.terminationSemantics === "killed_stalled"
      || state.spawnFailureReason != null
    );
    finalizeTeardownExit({
      exitCode,
      exitSignal,
      abnormal,
      spawnFailureReason: state.spawnFailureReason,
      terminationSemantics: state.terminationSemantics,
      interrupted,
      ...(state.commandFailed ? { commandFailed: true } : {}),
    }, stripInboxUnread);
    if (isClone && !host.shuttingDown && workload.callbacks?.onSessionClosed) {
      const reasonText = failedStart
        ? (result.error.message || result.error.code || "failed_to_start")
        : (exitSignal ? `signal ${exitSignal}` : result.outcome);
      try {
        workload.callbacks.onSessionClosed({
          requested,
          abnormal: abnormal || failedStart,
          stalled: state.terminationSemantics === "killed_stalled",
          ...(state.driverCommandFailed ? { commandFailed: true } : {}),
          reason: reasonText,
        });
      } catch {}
    }
  };

  const onEvent = (event: ManagedEvent) => {
    if (state.torndown) return;
    if (state.discardEvents) {
      if (isClone && event.type === "token_usage") {
        host.onAgentEvent(agentId, event, driverId, state);
        return;
      }
      if (event.type !== "session_closed") {
        host.log.warn("ignored event from discarded backend session owner", { agentId, event: event.type });
      }
      return;
    }
    if (event.sessionInstanceId !== state.sessionInstanceId
      || (state.superseded && host.state.agents[agentId]?.execution.sessionInstanceId !== state.sessionInstanceId)) {
      host.onAgentEvent(agentId, event, driverId, state);
      return;
    }
    const first = state.launchMsg ?? initialFirst;
    if (
      event.type === "command_failed"
      && first !== undefined
      && event.commandId === first.id
      && tryArmResetRequiredRecovery(event.error?.code, event.error?.message)
    ) {
      return;
    }
    if (
      isClone
      && !state.hasEstablished
      && event.type === "turn_completed"
      && event.result.outcome === "failed"
    ) {
      const errCode = event.result.error?.code;
      const errMsg = event.result.error?.message ?? "";
      if (
        (errCode === "reset_required" || errMsg.includes("reset_required"))
        && tryArmResetRequiredRecovery("reset_required", errMsg)
      ) {
        void state.session?.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
        return;
      }
    }
    if (event.type === "session_failed") {
      if (tryArmResetRequiredRecovery(event.error.code, event.error.message)) return;
      if (host.state.agents[agentId]?.turnActive) state.hadActiveTurnAtInterrupt = true;
      if (!state.hasEstablished) {
        reportSpawnFailure(event.error.code || "failed_to_start", {
          message: event.error.message,
          details: event.error.details,
        });
      }
    }
    if (event.type === "session_started") {
      const timeline = isClone ? undefined : host.opts.timeline;
      const trackAccount = host.opts.activeAccountIdFor !== undefined
        || state.accountId !== null
        || state.sessionScope !== undefined;
      const persisted = trackAccount
        ? timeline?.setSession(
          agentId,
          event.backendSessionId,
          event.sessionInstanceId,
          state.accountId,
          state.sessionScope,
        )
        : timeline?.setSession(agentId, event.backendSessionId, event.sessionInstanceId);
      if (persisted === false) {
        state.discardEvents = true;
        reportSpawnFailure("resume_control_update_failed", {
          message: "Backend session rejected because resume control could not be persisted",
        });
        void state.session?.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
        return;
      }
      state.hasEstablished = true;
      for (const cmdId of [...state.unreadHooks.keys()]) {
        if (!state.pendingDeliverySpans.has(cmdId)) state.unreadHooks.delete(cmdId);
      }
      clearHandshakeTimer();
      host.opts.onRuntimeSessionEstablished?.(driverId);
    }
    host.onAgentEvent(agentId, event, driverId, state);
  };

  const failedOpen = (error: unknown) => {
    revokeStateVoucher();
    const first = state.launchMsg ?? initialFirst;
    const code = (error as { code?: string } | undefined)?.code ?? "open_failed";
    const errMsg = error instanceof Error ? error.message : String(error);
    if (tryArmResetRequiredRecovery(code, errMsg)) {
      host.resumeSessions.delete(agentId);
      host.liveSessions.delete(agentId);
      host.dispatch({ type: "reset_session", agentId }, state);
      if (first) host.enqueueRewake(agentId, first);
      if (host.activeSpawnState.get(agentId) === state) {
        clearActiveSpawnMaps(host, agentId, state);
        host.dispatch({ type: "exit", agentId }, state);
      }
      return;
    }
    if (first?.includeWakeFooter) host.notifyUnreadDropped(agentId, first.unreadLaunchId);
    reportSpawnFailure(code, { message: String(error) });
    if (state.session) {
      const leakedSession = state.session;
      state.torndown = true;
      if (host.sessions.get(agentId) === leakedSession) host.sessions.delete(agentId);
      host.liveSessions.delete(agentId);
      const lifecycle = host.sessionLifecycles.get(leakedSession);
      if (lifecycle) void host.stopManagedSession(lifecycle);
      else void leakedSession.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
    }
    if (host.activeSpawnState.get(agentId) === state) {
      clearActiveSpawnMaps(host, agentId, state);
      const strippedInboxUnread = extractStrippedInboxUnread(host, agentId);
      try {
        host.dispatch({
          type: "exit",
          agentId,
          spawnFailureReason: state.spawnFailureReason,
          stripInboxUnread: true,
        }, state);
      } finally {
        for (const launchId of strippedInboxUnread) {
          host.notifyUnreadDropped(agentId, launchId, true);
        }
      }
    }
  };

  const hasUnreadPreparer = Boolean(workload?.prepareUnreadDelivery ?? host.opts.prepareUnreadDelivery);
  const prepareDeliveryBatch: DeliveryBatchPreparer | undefined = hasUnreadPreparer || Boolean(state.agentCliPath)
    ? async (batch, context) => {
        if (state.hasEstablished && !guardWarmCliDelivery(
          host, state, batch.map((m) => m.id), driverId, state.activeSpan != null, state.activeSpan,
        )) return [];
        if (!hasUnreadPreparer) return batch;
        const unreadIndices: number[] = [];
        for (let i = 0; i < batch.length; i += 1) {
          if (state.pendingUnreadMessages.has(batch[i]!.id)) {
            unreadIndices.push(i);
          }
        }
        if (unreadIndices.length === 0) return batch;
        const firstUnreadIdx = unreadIndices[0]!;
        const keptId = batch[firstUnreadIdx]!.id;
        const lastUnreadId = batch[unreadIndices[unreadIndices.length - 1]!]!.id;
        const preservedLaunchId = unreadIndices
          .map((idx) => state.pendingUnreadMessages.get(batch[idx]!.id)?.unreadLaunchId)
          .filter((id): id is string => id !== undefined)
          .at(-1);
        const lastUnreadMsg = state.pendingUnreadMessages.get(lastUnreadId)!;
        const representativeMsg: AgentMsg = {
          ...lastUnreadMsg,
          ...(preservedLaunchId !== undefined ? { unreadLaunchId: preservedLaunchId } : {}),
        };
        state.pendingUnreadMessages.set(keptId, {
          ...representativeMsg,
          id: keptId,
        });
        for (const dupIdx of unreadIndices.slice(1)) {
          host.skipPendingDelivery(state, batch[dupIdx]!.id);
        }
        const isStaleOrClosed = () => (
          host.shuttingDown
          || state.torndown
          || state.superseded
          || host.activeSpawnState.get(agentId) !== state
          || !state.pendingDeliverySpans.has(keptId)
        );
        const abortBatchForRollover = (prepared?: Awaited<ReturnType<typeof host.runUnreadPreparation>>) => {
          if (state.activeSpan !== null || !state.session || !host.pendingAccountRollover.delete(agentId)) return false;
          const unreadSet = new Set(unreadIndices);
          const requeue: AgentMsg[] = [];
          for (let i = 0; i < batch.length; i += 1) {
            const id = batch[i]!.id;
            if (!unreadSet.has(i)) {
              const orig = state.inputDeliveries.get(id);
              if (orig && !orig.ephemeral) requeue.push(orig);
            }
            if (state.pendingDeliverySpans.has(id)) host.skipPendingDelivery(state, id);
          }
          abortUnreadForAccountRollover(
            host,
            agentId,
            state.session,
            representativeMsg.unreadLaunchId,
            prepared,
            requeue,
          );
          return true;
        };
        if (isStaleOrClosed()) {
          if (state.pendingDeliverySpans.has(keptId)) {
            host.notifyUnreadDropped(agentId, representativeMsg.unreadLaunchId);
          }
          return [];
        }
        if (abortBatchForRollover()) return [];
        const delivery: "prompt" | "steer" = context?.delivery ?? (state.activeSpan == null ? "prompt" : "steer");
        const prepared = await host.runUnreadPreparation(agentId, representativeMsg, {
          delivery,
          ...(state.hasEstablished ? {} : { preSpawn: true }),
        });
        if (isStaleOrClosed()) {
          const retryable = !host.shuttingDown
            && !state.superseded
            && state.terminationSemantics !== "owner_request"
            && state.terminationSemantics !== "lifecycle_reset";
          if (prepared.kind === "deliver") {
            try {
              (prepared.onRejected ?? prepared.onReturned)?.(retryable);
            } catch {}
          }
          if (state.pendingDeliverySpans.has(keptId)) {
            host.notifyUnreadDropped(agentId, representativeMsg.unreadLaunchId, retryable);
          }
          return [];
        }
        if (abortBatchForRollover(prepared)) return [];
        if (prepared.kind === "skip") {
          host.skipPendingDelivery(state, keptId);
          try { prepared.onSkipped?.(); } catch {}
          const dropSet = new Set(unreadIndices);
          const remaining = batch.filter((_, idx) => !dropSet.has(idx));
          if (remaining.length > 0 && state.activeSpan == null) {
            const opened = host.openTurn(state);
            const pending = state.pendingDeliverySpans.get(remaining[0]!.id);
            if (pending) pending.span = opened;
          }
          return remaining;
        }
        const keptAttemptId = batch[firstUnreadIdx]?.attemptId;
        const preparedFormattedMsg = host.prepareDelivery({
          ...representativeMsg,
          id: keptId,
          text: prepared.text,
          includeWakeFooter: prepared.includeWakeFooter,
          preparedInput: undefined,
        }, agentId);
        const formattedMsg = keptAttemptId
          ? { ...preparedFormattedMsg, preparedInput: { ...preparedFormattedMsg.preparedInput, attemptId: keptAttemptId } }
          : preparedFormattedMsg;
        state.inputDeliveries.set(keptId, formattedMsg);
        host.registerPreparedUnreadHooks(state, keptId, representativeMsg.unreadLaunchId, prepared);
        if (state.activeSpan == null) {
          const opened = host.openTurn(state);
          const pending = state.pendingDeliverySpans.get(keptId);
          if (pending) pending.span = opened;
        }
        const dupSet = new Set(unreadIndices.slice(1));
        const resolved: AgentMessage[] = [];
        for (let i = 0; i < batch.length; i += 1) {
          if (dupSet.has(i)) continue;
          resolved.push(i === firstUnreadIdx ? formattedMsg.preparedInput : batch[i]!);
        }
        return resolved;
      }
    : undefined;

  return { reportSpawnFailure, teardown, onEvent, failedOpen, prepareDeliveryBatch, tryArmResetRequiredRecovery };
}
