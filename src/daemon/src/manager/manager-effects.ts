import { randomUUID } from "node:crypto";
import { MEMORY_MAINTENANCE_PROMPT } from "./memory-maintenance-prompt.js";
import {
  reduceManager,
  type ManagerEffect,
  type ManagerEvent,
} from "./manager-policy.js";
import type { ManagerRuntimeHost } from "./manager-context.js";
import { clearAccountRolloverTimer } from "./manager-runtime-config.js";
import {
  SESSION_STOP_GRACE_MS,
  normalizeTerminationCause,
  type ActiveSpawnState,
} from "./manager-trace-types.js";
import { deriveActivitySnapshot } from "./manager-trace-recorder.js";
import { clampBotOpDurationMs, emitBotSteer } from "../telemetry/op-telemetry-buffer.js";

const STALL_TIMEOUT_AUDIT_MESSAGE =
  "No response before timeout. Check your AI agent sign-in or network connection, then try again.";

export function dispatchManagerEvent(
  host: ManagerRuntimeHost,
  event: ManagerEvent,
  capturedOwner?: ActiveSpawnState,
): ManagerEffect[] {
  const before = deriveActivitySnapshot(host.state);
  const previousState = host.state;
  const { state, effects } = reduceManager(host.state, event);
  host.state = state;
  const eventAgentId = (event as { agentId?: string }).agentId;
  const closingOwner =
    event.type === "turn_completed" && eventAgentId && state !== previousState
      ? host.traceOwnerFor(eventAgentId, capturedOwner)
      : undefined;
  const closingSpan = closingOwner?.activeSpan ?? null;
  host.emitFsmTransitionTrace(event, effects, capturedOwner);
  if (closingOwner && closingSpan) {
    const errored = (event as { endReason?: unknown }).endReason === "errored";
    host.closeTurn(
      closingOwner,
      closingSpan,
      errored
        ? {
            event: "turn_end",
            outcome: "errored",
            terminationCause: normalizeTerminationCause(
              (event as { terminationCause?: unknown }).terminationCause,
            ),
          }
        : { event: "turn_end", outcome: "clean" },
    );
  }
  const sessionStoppingOrClosed = event.type === "turn_completed"
    && (
      capturedOwner?.session?.snapshot().state === "stopping"
      || capturedOwner?.session?.snapshot().state === "closed"
      || state.agents[event.agentId]?.resetting === true
    );
  if (
    (host.opts.onAgentActivity || host.opts.onAgentIdleSettled)
    && !sessionStoppingOrClosed
    && event.type !== "session_closed"
    && event.type !== "admission_started"
    && !(event.type === "admission_settled" && event.outcome === "accepted")
  ) {
    const after = deriveActivitySnapshot(state);
    for (const [agentId, activity] of Object.entries(after)) {
      if (!(agentId in before)) {
        host.publishedAgentActivity.set(agentId, activity);
        continue;
      }
      const previouslyPublished = host.publishedAgentActivity.get(agentId) ?? before[agentId];
      const postStartupTerminal = activity === "idle"
        && state.agents[agentId]?.execution.lease.state === "none"
        && state.agents[agentId]?.execution.lease.lastTerminal !== null;
      const publishable = event.type !== "spawned" || activity === "running" || postStartupTerminal;
      if (publishable && previouslyPublished !== activity) {
        host.opts.onAgentActivity?.({ agentId, state: activity });
        host.publishedAgentActivity.set(agentId, activity);
      } else if (event.type === "exit" && agentId === event.agentId && activity === "idle") {
        host.opts.onAgentIdleSettled?.(agentId);
      }
    }
  }
  const completed = new Set<ManagerEffect>();
  const deferSends = (agentId?: string): void => {
    const remaining = effects.filter((candidate): candidate is Extract<ManagerEffect, { type: "send" }> =>
      candidate.type === "send"
      && !completed.has(candidate)
      && !candidate.message.ephemeral
      && (agentId === undefined || candidate.agentId === agentId));
    for (const id of new Set(remaining.map((candidate) => candidate.agentId))) {
      const batch = remaining.filter((candidate) => candidate.agentId === id);
      batch.forEach((candidate) => completed.add(candidate));
      host.dispatch({
        type: "queue_delivery",
        agentId: id,
        messages: batch.map((candidate) => candidate.message),
      });
    }
  };
  try {
    for (const effect of effects) {
      if (completed.has(effect)) continue;
      if (effect.type === "send" && !host.canSend(effect.agentId)) {
        deferSends(effect.agentId);
        continue;
      }
      host.applyEffect(effect);
      completed.add(effect);
    }
  } catch (error) {
    deferSends();
    throw error;
  }
  return effects;
}

export function applyManagerEffect(host: ManagerRuntimeHost, effect: ManagerEffect): void {
  if (host.shuttingDown && (effect.type === "spawn" || effect.type === "send")) return;
  switch (effect.type) {
    case "spawn":
      host.doSpawn(effect.agentId, effect.messages, effect.resumeSessionId);
      break;
    case "send": {
      const session = host.sessions.get(effect.agentId);
      if (session && host.canSend(effect.agentId)) {
        const exactOwner = host.activeSpawnState.get(effect.agentId)!;
        const isUnread = Boolean(host.opts.prepareUnreadDelivery && effect.message.includeWakeFooter);
        const needsAsyncPrep = !host.opts.sessionSupportsBatchPreparation
          && (isUnread || host.deliveryPreparationTails.has(effect.agentId));
        if (needsAsyncPrep) {
          const baseId = effect.message.preparedInput?.id ?? effect.message.id!;
          const initialDeliveryMode = exactOwner.activeSpan != null ? "busy" : "idle";
          const requeue = !isUnread && !effect.message.ephemeral;
          host.beginPendingDelivery(exactOwner, baseId, effect.message, initialDeliveryMode, null, requeue);
          host.enqueueDeliveryStep(effect.agentId, async () => {
            const isStaleOrClosed = () => (
              host.shuttingDown
              || exactOwner.torndown
              || exactOwner.superseded
              || host.sessions.get(effect.agentId) !== session
              || host.activeSpawnState.get(effect.agentId) !== exactOwner
              || !host.canSend(effect.agentId)
            );
            const dropStale = () => {
              if (exactOwner.pendingDeliverySpans.has(baseId)) {
                host.settlePendingDelivery(exactOwner, baseId, isUnread ? "rejected" : "failed");
                exactOwner.inputDeliveries.delete(baseId);
              }
              if (isUnread) {
                const retryable = !host.shuttingDown && !exactOwner.superseded && exactOwner.terminationSemantics !== "owner_request";
                host.notifyUnreadDropped(effect.agentId, effect.message.unreadLaunchId, retryable);
              }
            };
            if (isStaleOrClosed()) {
              dropStale();
              return;
            }
            const prepared = isUnread
              ? await host.runUnreadPreparation(effect.agentId, effect.message, {
                  delivery: exactOwner.activeSpan != null ? "steer" : "prompt",
                })
              : null;
            if (isStaleOrClosed()) {
              dropStale();
              return;
            }
            if (prepared?.kind === "skip") {
              host.skipPendingDelivery(exactOwner, baseId);
              try { prepared.onSkipped?.(); } catch {}
              return;
            }
            const preparedMsg = prepared
              ? host.prepareDelivery({
                  ...effect.message,
                  id: baseId,
                  text: prepared.text,
                  includeWakeFooter: prepared.includeWakeFooter,
                  preparedInput: undefined,
                })
              : host.prepareDelivery({ ...effect.message, id: baseId });
            const finalMsg = exactOwner.retriedCommandIds.has(baseId)
              ? { ...preparedMsg, preparedInput: { ...preparedMsg.preparedInput, attemptId: randomUUID() } }
              : preparedMsg;
            const input = finalMsg.preparedInput;
            const hasExistingRoot = exactOwner.activeSpan != null;
            const associatedSpan = !hasExistingRoot
              ? host.openTurn(exactOwner)
              : exactOwner.activeSpan;
            const pendingTrace = exactOwner.pendingDeliverySpans.get(input.id);
            if (pendingTrace) pendingTrace.span = associatedSpan;
            exactOwner.inputDeliveries.set(input.id, finalMsg);
            if (prepared) {
              host.registerPreparedUnreadHooks(exactOwner, input.id, effect.message.unreadLaunchId, prepared);
            }
            host.submitSessionSend(effect.agentId, exactOwner, session, hasExistingRoot ? "busy" : "idle", input, hasExistingRoot, associatedSpan, false);
          });
          break;
        }
        const preparedMessage = host.prepareDelivery(effect.message);
        const message = exactOwner.retriedCommandIds.has(preparedMessage.preparedInput.id)
          ? { ...preparedMessage, preparedInput: { ...preparedMessage.preparedInput, attemptId: randomUUID() } }
          : preparedMessage;
        const input = message.preparedInput;
        const deferUnreadInSession = Boolean(host.opts.sessionSupportsBatchPreparation && isUnread);
        if (deferUnreadInSession) exactOwner.pendingUnreadMessages.set(input.id, message);
        const hasExistingRoot = exactOwner.activeSpan != null;
        const deliveryMode = hasExistingRoot ? "busy" : "idle";
        const associatedSpan = effect.mode === "idle" && !deferUnreadInSession
          ? host.openTurn(exactOwner)
          : exactOwner.activeSpan;
        host.beginPendingDelivery(
          exactOwner,
          input.id,
          message,
          deliveryMode,
          associatedSpan,
          !isUnread && !effect.message.ephemeral,
        );
        host.submitSessionSend(effect.agentId, exactOwner, session, effect.mode, input, hasExistingRoot, associatedSpan, true);
      } else {
        host.dispatch({
          type: "delivery_rejected",
          agentId: effect.agentId,
          message: effect.message,
          mode: effect.mode,
        });
      }
      break;
    }
    case "stop":
    case "terminate_stalled": {
      const session = host.sessions.get(effect.agentId);
      const spawnState = host.activeSpawnState.get(effect.agentId);
      const endedSessionId = host.liveSessions.get(effect.agentId) ?? "";
      if (effect.type === "terminate_stalled" && effect.recordSessionId) {
        const persisted = host.opts.timeline?.recordSessionStall?.(effect.agentId, effect.recordSessionId);
        if (persisted === false) {
          host.dispatch({
            type: "stall_control_failed",
            agentId: effect.agentId,
            sessionId: effect.recordSessionId,
            transition: "attempt",
          });
          host.log.error("stall recovery attempt was not persisted; termination deferred", {
            agentId: effect.agentId,
            sessionId: effect.recordSessionId,
          });
          host.emitErrorAudit(
            effect.agentId,
            "runtime",
            "resume_control_update_failed",
            "Stall termination deferred because the recovery attempt could not be persisted",
          );
          break;
        }
      }
      if (effect.type === "terminate_stalled" && effect.forgetSessionId) {
        const persisted = host.forgetSessionSources(effect.agentId, "stall_recovery", effect.forgetSessionId);
        if (!persisted) {
          host.dispatch({
            type: "stall_control_failed",
            agentId: effect.agentId,
            sessionId: effect.forgetSessionId,
            transition: "fence",
          });
          host.log.error("repeated-session fence was not persisted; termination deferred", {
            agentId: effect.agentId,
            sessionId: effect.forgetSessionId,
          });
          host.emitErrorAudit(
            effect.agentId,
            "runtime",
            "resume_control_update_failed",
            "Stall termination deferred because the exact session fence could not be persisted",
          );
          break;
        }
        if (spawnState) spawnState.discardEvents = true;
        host.log.warn("repeatedly stalled backend session fenced", {
          agentId: effect.agentId,
          sessionId: effect.forgetSessionId,
        });
      }
      const agent = host.state.agents[effect.agentId];
      const hadActiveTurn = Boolean(agent?.turnActive || spawnState?.hadActiveTurnAtInterrupt);
      if (effect.type === "terminate_stalled" && spawnState) {
        if (agent?.turnActive) spawnState.hadActiveTurnAtInterrupt = true;
        host.closeTurn(spawnState, spawnState.activeSpan, {
          event: "turn_abort",
          abortCause: "terminate_stalled",
        });
      }
      if (
        effect.type === "terminate_stalled"
        && hadActiveTurn
        && !agent?.resetting
        && !spawnState?.superseded
        && !host.shuttingDown
        && !spawnState?.stallAuditEmitted
      ) {
        if (spawnState) spawnState.stallAuditEmitted = true;
        host.emitErrorAudit(
          effect.agentId,
          "runtime",
          "stall_timeout",
          STALL_TIMEOUT_AUDIT_MESSAGE,
        );
      }
      if (spawnState) spawnState.suppressExitLog = true;
      if (effect.type === "terminate_stalled") {
        host.nonCleanEndMarker.set(effect.agentId, { cause: "killed_stalled" });
      }
      if (spawnState) {
        spawnState.terminationSemantics = effect.type === "terminate_stalled" ? "killed_stalled" : "idle_stop";
      }
      host.logSessionEnded(
        effect.agentId,
        effect.type === "stop" ? "stopped" : "terminate_stalled",
        endedSessionId,
      );
      host.opts.onSessionBoundaryReset?.(effect.agentId, {
        preservePending: true,
        ...(effect.type === "terminate_stalled" && effect.forgetSessionId ? { sessionForgotten: true } : {}),
      });
      if (effect.type === "terminate_stalled") {
        void Promise.resolve(host.opts.onAgentTeardown?.(effect.agentId, "stalled")).catch(() => {});
      }
      void session?.stop({
        reason: effect.type === "stop" ? "idle_timeout" : "stalled",
        forceAfterMs: SESSION_STOP_GRACE_MS,
      });
      host.opts.onAgentLocallyStopped?.({
        agentId: effect.agentId,
        reason: effect.type,
      });
      break;
    }
    case "clear_stall_recovery": {
      const persisted = host.opts.timeline?.clearSessionStall?.(effect.agentId, effect.sessionId);
      if (persisted === false) {
        host.dispatch({
          type: "stall_control_failed",
          agentId: effect.agentId,
          sessionId: effect.sessionId,
          transition: "clear",
        });
        host.log.error("stall recovery clear was not persisted; allowance remains consumed", {
          agentId: effect.agentId,
          sessionId: effect.sessionId,
        });
        host.emitErrorAudit(
          effect.agentId,
          "runtime",
          "resume_control_update_failed",
          "Stall recovery allowance remains consumed because its clear could not be persisted",
        );
      }
      break;
    }
    case "expire_admission": {
      const owner = host.activeSpawnState.get(effect.agentId);
      if (!owner || owner.sessionInstanceId !== effect.sessionInstanceId) break;
      owner.admissionExpired = true;
      if (!owner.turnEndRecorded) {
        owner.turnEndRecorded = true;
        try { host.opts.onTurnEnded?.({ agentId: effect.agentId, endReason: "admission_timeout" }); } catch {}
        try {
          host.opts.onOpTelemetry?.({
            kind: "operation",
            name: "daemon.agent_turn",
            surface: host.liveBackendIds.get(effect.agentId) ?? "unknown",
            target: "bot_turn",
            outcome: "timeout",
            errorCode: "expire_admission",
            endReason: "admission_timeout",
            durationMs: owner.turnStartedAtMs !== null ? Math.max(0, host.now() - owner.turnStartedAtMs) : 0,
          });
        } catch {}
      }
      host.opts.onSessionBoundaryReset?.(effect.agentId, { preservePending: true });
      void Promise.resolve(host.opts.onAgentTeardown?.(effect.agentId, "stalled")).catch(() => {});
      for (const commandId of effect.commandIds) {
        const expired = owner.pendingDeliverySpans.get(commandId);
        if (expired?.mode === "busy" && !expired.steerTelemetryEmitted) {
          expired.steerTelemetryEmitted = true;
          emitBotSteer(
            host.opts.onOpTelemetry,
            "bot_wake",
            "timeout",
            clampBotOpDurationMs(expired.submittedAtMs, host.now()),
            "expire_admission",
          );
        }
        owner.pendingDeliverySpans.delete(commandId);
        host.takeUnreadRejecter(effect.agentId, owner, commandId)?.(false);
      }
      host.closeTurn(owner, owner.activeSpan, { event: "turn_abort", abortCause: "send_threw" });
      owner.terminationSemantics = "killed_stalled";
      void owner.session?.stop({ reason: "stalled", forceAfterMs: SESSION_STOP_GRACE_MS });
      host.logSessionEnded(effect.agentId, "terminate_stalled");
      host.opts.onAgentLocallyStopped?.({ agentId: effect.agentId, reason: "terminate_stalled" });
      break;
    }
    case "requeue_delivery":
      host.dispatch({
        type: "delivery_rejected",
        agentId: effect.agentId,
        message: effect.message,
        mode: effect.mode,
      });
      break;
    case "maintain_idle_memory": {
      const agent = host.state.agents[effect.agentId];
      if (!agent || agent.sessionId !== effect.sessionId || agent.resetting) break;
      if (effect.reason !== "daily" && agent.idleSince === null) break;
      if (host.opts.canRunBackgroundWake && !host.opts.canRunBackgroundWake(effect.agentId, "maintain_idle_memory")) {
        break;
      }
      host.deliver(effect.agentId, {
        id: `${effect.agentId}:memory-maintenance:${randomUUID()}`,
        text: MEMORY_MAINTENANCE_PROMPT,
        memoryMaintenance: true,
      });
      break;
    }
    case "force_exit": {
      const session = host.sessions.get(effect.agentId);
      const state = host.activeSpawnState.get(effect.agentId);
      const hadActiveTurn = Boolean(
        state
        && !state.turnEndRecorded
        && (
          host.state.agents[effect.agentId]?.turnActive
          || state.hadActiveTurnAtInterrupt
          || state.turnStartedAtMs !== null
        ),
      );
      if (hadActiveTurn && state) {
        state.turnEndRecorded = true;
        try { host.opts.onTurnEnded?.({ agentId: effect.agentId, endReason: "abnormal_exit" }); } catch {}
        try {
          host.opts.onOpTelemetry?.({
            kind: "operation",
            name: "daemon.agent_turn",
            surface: host.liveBackendIds.get(effect.agentId) ?? "unknown",
            target: "bot_turn",
            outcome: "error",
            errorCode: "force_exit",
            endReason: "abnormal_exit",
            durationMs: state.turnStartedAtMs !== null ? Math.max(0, host.now() - state.turnStartedAtMs) : 0,
          });
        } catch {}
      }
      if (state) {
        host.closeTurn(state, state.activeSpan, {
          event: "turn_abort",
          abortCause: "force_exit",
        });
      }
      if (session) {
        void Promise.resolve(
          session.stop({ reason: "stalled", forceAfterMs: SESSION_STOP_GRACE_MS }),
        ).catch(() => {});
      } else {
        host.log.warn("force_exit: logical session handle is already absent", {
          agentId: effect.agentId,
          reason: effect.reason,
        });
      }
      host.opts.onSessionBoundaryReset?.(effect.agentId, { preservePending: true });
      void Promise.resolve(host.opts.onAgentTeardown?.(effect.agentId, "force_exit")).catch(() => {});
      if (state) {
        state.torndown = true;
        host.dropPendingUnreadForState(effect.agentId, state);
        state.pendingUnreadMessages.clear();
        state.unreadHooks.clear();
      }
      host.logSessionEnded(effect.agentId, "terminate_stalled");
      if (host.sessions.get(effect.agentId) === session) host.sessions.delete(effect.agentId);
      host.liveSessions.delete(effect.agentId);
      if (host.activeSpawnState.get(effect.agentId) === state) host.activeSpawnState.delete(effect.agentId);
      host.nonCleanEndMarker.delete(effect.agentId);
      host.pendingAccountRollover.delete(effect.agentId);
      clearAccountRolloverTimer(host, effect.agentId);
      host.opts.onAgentLocallyStopped?.({ agentId: effect.agentId, reason: "terminate_stalled" });
      host.dispatch({ type: "exit", agentId: effect.agentId, terminationSemantics: "force_exit", stripInboxUnread: true });
      break;
    }
  }
}
