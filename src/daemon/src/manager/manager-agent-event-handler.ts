import { randomUUID } from "node:crypto";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { tokenUsageCapability, type TurnEndReason } from "@alook/shared";
import {
  clampBotOpDurationMs,
  emitBotSteer,
  emitBotTtft,
} from "../telemetry/op-telemetry-buffer.js";
import { sanitizeCloneErrorCode } from "../telemetry/native-analytics.js";
import { interruptedTurnMessage, type ManagerEvent } from "./manager-policy.js";
import type { ManagerRuntimeHost } from "./manager-context.js";
import {
  clearAccountRolloverTimer,
  enqueueAccountSwitchRecoveryIfIdle,
  hasPendingBoundaryUpdate,
  isCloneBackOnActiveAccount,
} from "./manager-runtime-config.js";
import {
  deriveActivity,
  emitMainBotAuditEvent,
  emitWorkloadRuntimeError,
  emitWorkloadTurnEnded,
} from "./manager-trace-recorder.js";
import {
  SESSION_STOP_GRACE_MS,
  type ActiveSpawnState,
  type ManagedEvent,
} from "./manager-trace-types.js";
import { extractToolAudit, scrubAuditSecrets, truncateAuditText } from "./tool-audit-extractor.js";

export function handleAgentEvent(
  host: ManagerRuntimeHost,
  agentId: string,
  event: ManagedEvent,
  runtimeId: BuiltinBackendId,
  owner: ActiveSpawnState,
): void {
  if (event.type === "session_closed") return;
  if (!owner.sessionInstanceId || event.sessionInstanceId !== owner.sessionInstanceId) {
    host.log.warn("ignored event from stale session epoch", {
      agentId,
      event: event.type,
      expectedSessionInstanceId: owner.sessionInstanceId,
    });
    return;
  }
  const workload = host.workloads.get(agentId);
  const isClone = workload?.kind === "clone";
  if (
    owner.superseded
    && host.state.agents[agentId]?.execution.sessionInstanceId !== owner.sessionInstanceId
    && !(isClone && event.type === "token_usage")
  ) {
    host.log.warn("ignored event from superseded session owner", { agentId, event: event.type });
    return;
  }
  const ownerAgentId = workload?.ownerAgentId ?? agentId;
  const turnTarget = isClone ? "clone_turn" : "bot_turn";
  const wakeSurface = isClone ? "local_clone" : "bot_wake";
  const sessionSuperseded = owner.superseded;
  const observeModel = (model: string) => {
    if (model === owner.observedModel) return;
    owner.observedModel = model;
    workload?.callbacks?.onModelObserved?.(model);
    if (isClone) {
      const liveAgent = host.state.agents[agentId];
      if (liveAgent && deriveActivity(liveAgent) === "running") {
        host.emitEffectiveActivity(ownerAgentId, "clone", undefined, {
          workloadId: agentId,
          state: "running",
          backendId: runtimeId,
          model,
        });
      }
    }
  };
  if (
    event.type === "model_observed"
    && event.observation?.model
    && event.observation.source !== "aggregate"
    && (!event.attribution || event.attribution.scope === "root")
  ) {
    observeModel(event.observation.model);
  }
  if (event.type === "session_activity" && !sessionSuperseded) {
    host.dispatch({ type: "session_activity", agentId, sessionInstanceId: event.sessionInstanceId, observation: event.observation, nowMs: host.now() }, owner);
    if (
      (host.pendingRuntimeConfigUpdates.has(agentId) || host.pendingAccountRollover.has(agentId))
      && host.sessions.get(agentId) === owner.session
      && host.canConvergeRuntimeConfigNow(host.state.agents[agentId])
    ) {
      void host.convergeRuntimeConfig(agentId);
    }
  }
  const runtimeError = event.type === "session_failed"
    ? event.error
    : event.type === "turn_completed" && event.result.outcome === "failed"
      ? event.result.error
      : undefined;
  if (runtimeError !== undefined && !sessionSuperseded) {
    host.emitErrorAudit(agentId, "runtime", runtimeError.code, runtimeError.message);
    if (!(event.type === "session_failed" && !owner.hasEstablished)) {
      const resetsAt = typeof runtimeError.details?.resetsAt === "string" ? runtimeError.details.resetsAt : undefined;
      emitWorkloadRuntimeError(host, agentId, owner, {
        backendId: runtimeId,
        code: runtimeError.code,
        message: runtimeError.message,
        resetsAt,
        ...(event.type === "turn_completed" || event.type === "session_failed"
          ? { notifyTurnFailed: { beforeStart: event.type === "session_failed" || owner.turnStartedAtMs === null } }
          : {}),
      });
    }
    if (host.nonCleanEndMarker.get(agentId)?.cause !== "killed_stalled") {
      host.nonCleanEndMarker.set(agentId, { cause: "runtime_error", detail: runtimeError.message });
    }
    const agent = host.state.agents[agentId];
    if (
      agent?.resetting &&
      agent.resettingSince !== null &&
      host.now() - agent.resettingSince >= host.state.resetStuckThresholdMs
    ) {
      host.log.warn("runtime error during a stuck reset window", {
        agentId,
        resettingForMs: host.now() - agent.resettingSince,
        message: runtimeError.message,
      });
    }
  }
  if (host.opts.onBotAuditEvent && !isClone) {
    const isAssistantCompleted =
      event.type === "assistant_message_completed"
      || (event.type === "activity" && event.kind === "assistant_message_completed");
    if (isAssistantCompleted && event.text && event.text.length > 0) {
      const { text, truncated, chars } = truncateAuditText(scrubAuditSecrets(event.text));
      emitMainBotAuditEvent(host, agentId, {
        kind: "text",
        payload: { text, truncated: truncated || event.truncated === true, chars },
      }, "text");
    }
    if (event.type === "tool_started") {
      const audit = extractToolAudit(event.name, event.input);
      if (!audit.suppressed) {
        const payload = audit.target !== undefined
          ? { name: audit.name, target: audit.target }
          : { name: audit.name };
        emitMainBotAuditEvent(host, agentId, { kind: "tool_call", payload }, "tool_call");
      }
    }
  }
  if (event.type === "session_started") {
    host.dispatch({
      type: "backend_session",
      agentId,
      sessionId: event.backendSessionId,
      stalledBefore: owner.stalledSessionIdAtLaunch === event.backendSessionId,
      nowMs: host.now(),
    }, owner);
    host.liveSessions.set(agentId, event.backendSessionId);
    if (isClone) {
      workload.callbacks?.onSessionStarted?.({
        sessionId: event.backendSessionId,
        backendId: runtimeId,
        accountId: owner.accountId,
        ...(owner.sessionScope !== undefined ? { sessionScope: owner.sessionScope } : {}),
      });
    }
    if (!isClone) host.opts.onAgentSession?.({
      agentId,
      sessionId: event.backendSessionId,
      launchId: host.launchIds.get(agentId) ?? "",
    });
    host.log.info("agent session established", {
      agentId,
      sessionId: event.backendSessionId,
      runtime: runtimeId,
    });
  }
  if (event.type === "token_usage_status") {
    owner.turnUsageUnavailable = event.status === "unavailable";
    if (!isClone) host.opts.onTokenUsageStatus?.({ agentId, backendId: runtimeId, status: event.status });
  }
  if (event.type === "token_usage") {
    owner.turnHasTokenUsage = true;
    owner.turnUsageUnavailable = false;
    if (event.model && !sessionSuperseded && !owner.discardEvents) observeModel(event.model);
    const resolvedModel = isClone
      ? (event.model ?? owner.observedModel ?? owner.session?.snapshot().observedModel?.model
        ?? owner.configuredModel ?? null)
      : event.model;
    const identity = event.identity && workload?.formatUsageIdentity
      ? workload.formatUsageIdentity(event.identity)
      : event.identity;
    host.opts.onTokenUsage?.({
      agentId: ownerAgentId,
      ...(workload?.cloneHandle ? { cloneHandle: workload.cloneHandle } : {}),
      backendId: runtimeId,
      usage: event.usage,
      ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
      ...(event.byModel && event.byModel.length > 0 ? { byModel: event.byModel } : {}),
      ...(identity ? { identity } : {}),
    });
    if (!sessionSuperseded && !owner.discardEvents) {
      workload?.callbacks?.onTokenMilestone?.(event.usage, identity);
    }
  }
  if (event.type === "context_usage" && !sessionSuperseded && !isClone) {
    host.opts.onContextUsage?.({
      agentId,
      backendId: runtimeId,
      used: event.used,
      ...(event.limit !== undefined ? { limit: event.limit } : {}),
    });
  }
  if (event.type === "rate_limits") {
    host.opts.onProviderQuota?.({
      agentId: ownerAgentId,
      ...(workload?.cloneHandle ? { cloneHandle: workload.cloneHandle } : {}),
      backendId: runtimeId,
      quota: event.quota,
      accountId: owner.accountId,
    });
  }
  if (event.type === "turn_started") {
    const startedAtMs = host.now();
    owner.turnStartedAtMs = startedAtMs;
    owner.turnTtftRecorded = false;
    owner.turnIsCold = !owner.wasPreopened && owner.completedTurnsInSpawn === 0;
    let warmStartMs: number | null = null;
    for (const commandId of event.commandIds) {
      const ts = owner.pendingDeliverySpans.get(commandId)?.submittedAtMs
        ?? owner.acceptedIdleDeliveries.get(commandId);
      owner.acceptedIdleDeliveries.delete(commandId);
      if (ts !== undefined && (warmStartMs === null || ts < warmStartMs)) warmStartMs = ts;
    }
    owner.turnWarmStartedAtMs = warmStartMs ?? startedAtMs;
    owner.turnHasTokenUsage = false;
    owner.turnUsageUnavailable = false;
    owner.turnEndRecorded = false;
    owner.admissionExpired = false;
    if (!isClone) {
      try { host.opts.onTurnStarted?.({ agentId }); } catch {}
      owner.timelineTurnOwner = {
        sessionInstanceId: event.sessionInstanceId,
        rootTurnId: event.turnId,
        barrierGeneration: host.opts.timeline?.barrierGeneration(agentId) ?? 0,
      };
      host.opts.timeline?.beginTurn(agentId, owner.timelineTurnOwner);
    }
    for (const commandId of event.commandIds) {
      host.settlePendingDelivery(owner, commandId, "accepted");
      host.notifyCommandAccepted(agentId, owner, commandId);
      const pendingMsgs = owner.pendingTimelineInboxPulls.get(commandId);
      if (pendingMsgs) {
        owner.pendingTimelineInboxPulls.delete(commandId);
        if (owner.timelineTurnOwner) {
          host.opts.timeline?.recordInboxPull?.(agentId, owner.timelineTurnOwner, pendingMsgs);
        }
      }
    }
  }
  if (
    !sessionSuperseded
    && !owner.turnTtftRecorded
    && owner.turnStartedAtMs !== null
    && (
      event.type === "assistant_message_delta"
      || event.type === "assistant_reasoning_delta"
      || event.type === "assistant_message_completed"
      || event.type === "assistant_reasoning_completed"
      || event.type === "tool_started"
    )
  ) {
    owner.turnTtftRecorded = true;
    const nowMs = host.now();
    const turnTtftMs = Math.max(0, nowMs - owner.turnStartedAtMs);
    const botTtftStartMs = owner.turnIsCold
      ? owner.spawnStartedAtMs
      : (owner.turnWarmStartedAtMs ?? owner.turnStartedAtMs);
    try {
      host.opts.onOpTelemetry?.({
        kind: "operation",
        name: "daemon.agent_ttft",
        surface: runtimeId,
        target: turnTarget,
        outcome: "ok",
        durationMs: turnTtftMs,
      });
    } catch {}
    emitBotTtft(
      host.opts.onOpTelemetry,
      wakeSurface,
      owner.turnIsCold ? "cold" : "warm",
      clampBotOpDurationMs(botTtftStartMs, nowMs),
    );
  }
  if (event.type === "assistant_message_completed" && event.text.length > 0) {
    const timelineTurnOwner = owner.timelineTurnOwner;
    if (
      timelineTurnOwner
      && timelineTurnOwner.sessionInstanceId === event.sessionInstanceId
      && timelineTurnOwner.rootTurnId === event.turnId
    ) {
      host.opts.timeline?.recordAssistantMessage(
        agentId,
        timelineTurnOwner,
        event.text,
        event.truncated,
      );
    }
  }
  if (event.type === "command_returned" && !sessionSuperseded) {
    const cmdId = event.input.commandId;
    const original = owner.inputDeliveries.get(cmdId);
    const input = original?.preparedInput;
    if (
      !original
      || !input
      || (event.input.attemptId !== undefined && (input.attemptId ?? input.id) !== event.input.attemptId)
    ) return;
    const returnedPending = owner.pendingDeliverySpans.get(cmdId);
    if (returnedPending?.mode === "busy" && !returnedPending.steerTelemetryEmitted) {
      returnedPending.steerTelemetryEmitted = true;
      emitBotSteer(
        host.opts.onOpTelemetry,
        wakeSurface,
        "cancelled",
        clampBotOpDurationMs(returnedPending.submittedAtMs, host.now()),
        "steer_returned",
      );
    } else if (owner.acceptedBusySteers.has(cmdId)) {
      const acceptedAtMs = owner.acceptedBusySteers.get(cmdId);
      owner.acceptedBusySteers.delete(cmdId);
      emitBotSteer(
        host.opts.onOpTelemetry,
        wakeSurface,
        "cancelled",
        clampBotOpDurationMs(acceptedAtMs, host.now()),
        "steer_returned",
      );
    }
    const unreadHook = owner.unreadHooks.get(cmdId);
    owner.inputDeliveries.delete(cmdId);
    host.clearCommandHooks(owner, cmdId);
    host.settlePendingDelivery(owner, cmdId, "skipped");
    if (
      returnedPending?.mode === "idle"
      && owner.turnStartedAtMs === null
      && returnedPending.span
      && returnedPending.span === owner.activeSpan
    ) {
      host.closeTurn(owner, returnedPending.span, { event: "turn_abort", abortCause: "start_rejected" });
    }
    const retryable = event.evidence !== "unknown" && event.retryable;
    if (unreadHook) {
      // Hard Rule: manager-runtime never re-queues ephemeral unread deliveries.
      try { unreadHook.onReturned?.(retryable); } catch {}
      if (!retryable) {
        host.emitErrorAudit(agentId, "runtime", "input_delivery_returned", `Input responsibility returned (${event.evidence}): ${event.reason}`);
      }
      return;
    }
    if (original.ephemeral) return;
    if (retryable) {
      const retried = { ...original, preparedInput: { ...input, attemptId: randomUUID(), delivery: "next_turn" as const } };
      host.dispatch({ type: "queue_delivery", agentId, messages: [retried] }, owner);
    } else {
      host.emitErrorAudit(agentId, "runtime", "input_delivery_returned", `Input responsibility returned (${event.evidence}): ${event.reason}`);
    }
    return;
  }
  if (event.type === "command_queued") host.acknowledgePendingDelivery(owner, event.commandId);
  if (event.type === "command_accepted") {
    const staleAfterTurnForBoundary =
      host.state.agents[agentId]?.execution.lease.state === "none"
      && hasPendingBoundaryUpdate(host, agentId)
      && owner.unreadHooks.has(event.commandId);
    if (staleAfterTurnForBoundary) {
      const unreadHook = owner.unreadHooks.get(event.commandId);
      owner.inputDeliveries.delete(event.commandId);
      host.clearCommandHooks(owner, event.commandId);
      host.settlePendingDelivery(owner, event.commandId, "skipped");
      try {
        unreadHook?.onReturned?.(true);
      } catch {}
    } else {
      host.settlePendingDelivery(owner, event.commandId, "accepted", true);
      host.notifyCommandAccepted(agentId, owner, event.commandId);
    }
  }
  if (event.type === "command_failed") {
    if (event.error && !sessionSuperseded) {
      const resetsAt = typeof event.error.details?.resetsAt === "string" ? event.error.details.resetsAt : undefined;
      emitWorkloadRuntimeError(host, agentId, owner, {
        backendId: runtimeId, code: event.error.code, message: event.error.message, resetsAt,
      });
    }
    const inputFailure = event.scope === "input" || (event.scope !== "turn" && owner.pendingDeliverySpans.get(event.commandId)?.mode === "busy");
    host.handleFailedCommand({
      agentId,
      owner,
      commandId: event.commandId,
      inputFailure,
      retryable: event.error?.retryable === true,
      code: event.error?.code ?? "command_failed",
      detail: event.error?.message ?? "Command failed",
      shouldAbortRoot: (pending) => Boolean(pending && !sessionSuperseded && host.state.agents[agentId]?.status === "running"),
      stopSession: () => {
        owner.driverCommandFailed = true;
        void owner.session?.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS });
      },
    });
  }
  const rootWork = (() => {
    switch (event.type) {
      case "turn_started":
        return { type: "turn_started" as const, turnId: event.turnId, commandIds: event.commandIds };
      case "work_heartbeat":
      case "assistant_reasoning_completed":
      case "assistant_message_completed":
        return { type: "turn_work" as const, turnId: event.turnId };
      case "tool_started":
        return { type: "turn_tool_started" as const, turnId: event.turnId, callId: event.callId };
      case "tool_finished":
        return { type: "turn_tool_finished" as const, turnId: event.turnId, callId: event.callId };
      case "compaction_started":
      case "compaction_finished":
      case "review_started":
      case "review_finished":
        return { type: "turn_work" as const, turnId: event.turnId };
      case "internal_progress":
        return event.turnId ? { type: "turn_work" as const, turnId: event.turnId } : null;
      default:
        return null;
    }
  })();
  if (rootWork) {
    const wasActive = host.state.agents[agentId]?.turnActive === true;
    host.dispatch({
      ...rootWork,
      agentId,
      sessionInstanceId: event.sessionInstanceId,
      nowMs: host.now(),
    }, owner);
    if (!wasActive && host.state.agents[agentId]?.turnActive && !owner.activeSpan) host.openTurn(owner);
  }
  const nativeSignal = (() => {
    switch (event.type) {
      case "turn_started":
        return { kind: "turn_started" as const, phase: "inference" as const, turnId: event.turnId };
      case "backend_turn_started":
        return {
          kind: "backend_turn_started" as const,
          phase: "inference" as const,
          turnId: event.turnId,
          backendTurnId: event.backendTurnId,
        };
      case "assistant_reasoning_completed":
        return { kind: "thinking" as const, phase: "inference" as const, turnId: event.turnId };
      case "assistant_message_completed":
        return { kind: "text" as const, phase: "inference" as const, turnId: event.turnId };
      case "work_heartbeat":
        return { kind: "internal_progress" as const, phase: "inference" as const, turnId: event.turnId };
      case "tool_started":
        return { kind: "tool_call" as const, phase: "tool" as const, turnId: event.turnId };
      case "tool_finished":
        return { kind: "tool_output" as const, phase: "inference" as const, turnId: event.turnId };
      case "compaction_started":
      case "compaction_finished":
      case "review_started":
      case "review_finished":
      case "internal_progress":
        return event.turnId
          ? { kind: "internal_progress" as const, phase: "inference" as const, turnId: event.turnId }
          : null;
      case "recovery":
        return event.turnId
          ? {
              kind: "recovery" as const,
              phase: event.stage === "retrying" ? "recovery" as const : "inference" as const,
              recoveryStage: event.stage,
              turnId: event.turnId,
            }
          : null;
      case "turn_completed":
        return { kind: "turn_end" as const, phase: "terminal" as const, turnId: event.turnId };
      default:
        return null;
    }
  })();
  if (nativeSignal) {
    host.dispatch({
      type: "runtime_signal",
      agentId,
      sessionInstanceId: event.sessionInstanceId,
      ...nativeSignal,
      nowMs: host.now(),
    }, owner);
  }
  if (event.type === "turn_completed") {
    for (const commandId of event.commandIds) {
      owner.inputDeliveries.delete(commandId);
      host.clearCommandHooks(owner, commandId);
    }
    const marker = host.nonCleanEndMarker.get(agentId);
    const interrupted = event.result.outcome === "interrupted" && marker === undefined;
    const ok = event.result.outcome !== "failed" && marker === undefined;
    const stalled = !ok && marker?.cause === "killed_stalled";
    const turnOutcome = interrupted ? "cancelled" : ok ? "ok" : stalled ? "timeout" : "error";
    const endReason: TurnEndReason = !ok
      ? (stalled ? "stall_timeout" : "errored")
      : interrupted
        ? "interrupted"
        : owner.turnHasTokenUsage
          ? "completed"
          : (owner.turnUsageUnavailable || tokenUsageCapability(runtimeId) !== "supported")
            ? "usage_unavailable"
            : "completed_no_usage";
    owner.turnEndRecorded = true;
    owner.completedTurnsInSpawn += 1;
    owner.turnHasTokenUsage = false;
    owner.turnUsageUnavailable = false;
    const turnDurationMs = owner.turnStartedAtMs !== null ? Math.max(0, host.now() - owner.turnStartedAtMs) : 0;
    owner.turnStartedAtMs = null;
    owner.turnTtftRecorded = false;
    const turnErrorCode = !ok
      ? (stalled
        ? (isClone ? "stuck_turn" : "killed_stalled")
        : isClone
          ? sanitizeCloneErrorCode(runtimeError?.code ?? marker?.cause, "errored")
          : (runtimeError?.code ?? marker?.cause ?? "turn_failed"))
      : undefined;
    const suppressSpawnDuplicateOp = !ok && owner.hasReportedSpawnFailure && !owner.hasEstablished;
    emitWorkloadTurnEnded(host, agentId, {
      backendId: runtimeId,
      endReason,
      ...(turnErrorCode ? { errorCode: turnErrorCode } : {}),
      durationMs: turnDurationMs,
      emitTurnEnded: isClone,
      ...(suppressSpawnDuplicateOp ? {} : { op: { outcome: turnOutcome } }),
    });
    const sessionState = owner.session?.snapshot().state;
    const sessionClosing = sessionState === "stopping" || sessionState === "closed"
      || owner.superseded || owner.discardEvents || host.state.agents[agentId]?.resetting === true;
    try {
      if (!isClone) host.opts.onTurnCompleted?.({
        agentId,
        ok,
        interrupted,
        endReason,
        sessionClosing,
        sessionId: host.liveSessions.get(agentId) ?? null,
        launchId: host.launchIds.get(agentId) ?? null,
      });
    } catch {
      // Post-turn hook must never disrupt runtime event processing.
    }
    host.logSessionEnded(agentId, "turn_end");
    host.nonCleanEndMarker.delete(agentId);
    const completionEvent: Extract<ManagerEvent, { type: "turn_completed" }> = !ok
      ? {
          type: "turn_completed",
          agentId,
          sessionInstanceId: event.sessionInstanceId,
          nowMs: host.now(),
          turnId: event.turnId,
          endReason: "errored",
          terminationCause: marker?.cause ?? "runtime_error",
          ...(marker?.detail !== undefined ? { errorDetail: marker.detail } : {}),
        }
      : interrupted
        ? {
            type: "turn_completed",
            agentId,
            sessionInstanceId: event.sessionInstanceId,
            nowMs: host.now(),
            turnId: event.turnId,
            endReason: "interrupted",
          }
        : {
            type: "turn_completed",
            agentId,
            sessionInstanceId: event.sessionInstanceId,
            nowMs: host.now(),
            turnId: event.turnId,
          };
    const isCurrentOwner = () =>
      !host.shuttingDown
      && !owner.superseded
      && !owner.torndown
      && owner.session !== null
      && host.sessions.get(agentId) === owner.session;
    const hasInFlightSteer = (host.state.agents[agentId]?.pendingAdmissions ?? []).some(
      (entry) => entry.mode === "busy" && !event.commandIds.includes(entry.commandId),
    );
    const canRunTurnEndConvergence =
      isCurrentOwner()
      && !host.state.agents[agentId]?.resetting
      && host.state.agents[agentId]?.sessionActivity?.status !== "running"
      && !hasInFlightSteer;
    const finishTurn = (forceRestart: boolean) => {
      if (!isCurrentOwner()) return;
      const hadRollover = host.pendingAccountRollover.delete(agentId);
      const needsRollover = hadRollover && !isCloneBackOnActiveAccount(host, agentId, owner);
      if (hadRollover && !needsRollover) clearAccountRolloverTimer(host, agentId);
      const shouldRestart = forceRestart || needsRollover;
      if (shouldRestart) host.markResetting(agentId);
      host.dispatch(completionEvent, owner);
      if (hadRollover && interrupted) {
        if (needsRollover) {
          enqueueAccountSwitchRecoveryIfIdle(host, agentId);
        } else if (!host.workloads.get(agentId)?.hasPendingUnread?.()) {
          host.deliver(agentId, interruptedTurnMessage(agentId, "account_switch", host.now()));
        }
      }
      if (shouldRestart && owner.session) {
        void host.restartForRuntimeConfig(agentId, owner.session, needsRollover ? { forgetSession: true } : undefined);
      }
    };
    if (host.pendingRuntimeConfigUpdates.has(agentId) && canRunTurnEndConvergence) {
      void host.convergeRuntimeConfig(agentId, false)
        .then((result) => finishTurn(result === "saved_for_start"))
        .catch((error) => {
          host.log.error("runtime config convergence failed", { agentId, error: String(error) });
          finishTurn(true);
        });
      return;
    }
    if (host.pendingAccountRollover.has(agentId) && canRunTurnEndConvergence) {
      finishTurn(false);
      return;
    }
    if (host.pendingAccountRollover.has(agentId) && interrupted && !canRunTurnEndConvergence) {
      owner.pendingInterruptedSwitch = true;
    }
    host.dispatch(completionEvent, owner);
  }
}
