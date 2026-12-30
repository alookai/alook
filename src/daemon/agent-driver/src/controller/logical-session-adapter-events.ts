import type { BackendId } from "../contract.js";
import type { AdapterEvent, RuntimeLane } from "../internal/adapter.js";
import { scrubDriverErrorMessage, stableErrorCode } from "../internal/errors.js";
import { modelObservation } from "../internal/model-observation.js";
import {
  appendSemanticFragment,
  boundedSemanticCompletion,
  driverError,
  emptySemanticAssembler,
  finishSemanticAssembler,
  jsonValue,
  toolCallId,
  WORK_HEARTBEAT_MIN_INTERVAL_MS,
} from "./logical-session-types.js";
import type { LogicalSessionContext } from "./logical-session-types.js";
import {
  emitSessionEvent,
  finishToolUse,
  flushSessionContent,
  returnCommandInput,
  startToolUse,
} from "./logical-session-events.js";

function isClosedPerTurnLaneTail<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  physicalOwner: RuntimeLane,
  generation: number,
): boolean {
  if (ctx.adapter.execution.lifetime !== "turn" || ctx.activeTurn) return false;
  const tombstone = ctx.closedLaneTombstone;
  return tombstone?.state === "closed"
    && tombstone.sessionInstanceId === ctx.sessionInstanceId
    && tombstone.physicalOwner === physicalOwner
    && tombstone.generation === generation;
}

export function reopenClosedLane<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  event: AdapterEvent,
  physicalOwner: RuntimeLane,
  generation: number,
): string | undefined {
  // Defense in depth for direct/internal callers. Normal event delivery drops
  // every event from a closed per-turn transport before any shared-state side
  // effect in onAdapterEvent's switch can run.
  if (ctx.adapter.execution.lifetime === "turn") return undefined;
  const isRootWork = event.kind === "tool_call"
    || event.kind === "compaction_started"
    || event.kind === "review_started"
    || event.kind === "internal_progress";
  if (!isRootWork) return undefined;
  const tombstone = ctx.closedLaneTombstone;
  if (
    !tombstone
    || tombstone.sessionInstanceId !== ctx.sessionInstanceId
    || tombstone.physicalOwner !== physicalOwner
    || tombstone.generation !== generation
  ) return undefined;
  tombstone.state = "reopened_after_terminal";
  ctx.activeTurn = {
    turnId: tombstone.localTurnId,
    commandIds: tombstone.commandIds,
    ...(tombstone.terminalOwner ? { terminalOwner: tombstone.terminalOwner } : {}),
    pendingMessage: emptySemanticAssembler(),
    pendingReasoning: emptySemanticAssembler(),
    lastWorkHeartbeatAt: null,
  };
  ctx.state = "working";
  return tombstone.localTurnId;
}

export function handleAdapterEvent<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  event: AdapterEvent,
  physicalOwner: RuntimeLane,
  generation: number,
): void {
  if (ctx.state === "closed" || ctx.state === "stopping" || ctx.finishing) return;
  if (isClosedPerTurnLaneTail(ctx, physicalOwner, generation)) return;
  if (event.kind === "session_activity") {
    if (event.observation.status === "idle") flushSessionContent(ctx);
    ctx.activity = event.observation;
    emitSessionEvent(ctx, { type: "session_activity", observation: event.observation });
    return;
  }
  const observation = event.kind === "model_observed"
    ? modelObservation(event.observation.model, event.observation.source, event.observation.provider, event.observation.responseId)
    : event.kind === "configuration_observed" && event.observation.evidence === "observed" && event.observation.effective === "current"
      ? modelObservation(event.observation.model, "session")
      : undefined;
  if (observation) {
    emitSessionEvent(ctx, {
      type: "model_observed",
      observation: observation.observation,
      attribution: event.attribution ?? { scope: "root" },
      ...(ctx.activeTurn ? { turnId: ctx.activeTurn.turnId } : {}),
    });
  }
  if (event.kind === "model_observed") return;
  if (event.attribution?.scope === "session" && (event.kind === "assistant_message_delta" || event.kind === "assistant_reasoning_delta")) {
    appendSemanticFragment(event.kind === "assistant_message_delta" ? ctx.sessionMessage : ctx.sessionReasoning, event.text);
    if (event.text && !ctx.sessionContentTimer) {
      ctx.sessionContentTimer = setTimeout(() => {
        ctx.sessionContentTimer = undefined;
        if (ctx.state !== "closed" && ctx.state !== "stopping") flushSessionContent(ctx);
      }, 500);
      ctx.sessionContentTimer.unref?.();
    }
    return;
  }
  if (event.attribution?.scope === "child" || event.attribution?.scope === "unknown" || event.attribution?.scope === "session") {
    emitSessionEvent(ctx, {
      type: "activity",
      attribution: event.attribution,
      kind: event.kind === "internal_progress" ? event.itemType ?? event.kind : event.kind,
      ...("text" in event ? { text: boundedSemanticCompletion(event.text).text } : {}),
      ...("callId" in event ? { callId: event.callId } : {}),
      ...("name" in event ? { name: event.name } : {}),
      ...("input" in event ? { input: jsonValue(event.input) } : {}),
      ...("outcome" in event ? { outcome: event.outcome } : {}),
      ...("output" in event ? { output: jsonValue(event.output) } : {}),
    });
    return;
  }
  const turnId = ctx.activeTurn?.turnId ?? ctx.ops.reopenClosedLaneForWork(event, physicalOwner, generation);
  switch (event.kind) {
    case "input_returned":
      for (const input of event.inputs) returnCommandInput(ctx, input, event.evidence, event.reason, event.retryable === true);
      return;
    case "input_observed":
      for (const input of event.inputs) {
        const record = ctx.commands.get(JSON.stringify([input.commandId, input.attemptId]));
        if (!record || record.returned || record.observations.has(event.evidence)) continue;
        record.observations.add(event.evidence);
        if (record.admitted) emitSessionEvent(ctx, { type: "input_observed", input, evidence: event.evidence });
      }
      return;
    case "configuration_observed":
      emitSessionEvent(ctx, { type: "configuration_observed", observation: event.observation });
      return;
    case "session_init":
      if (ctx.launch.resumeSessionId && ctx.resumeOutcome === "pending") {
        ctx.resumeOutcome = event.acquisition?.status === "resumed" && event.sessionId === ctx.launch.resumeSessionId
          ? "resumed"
          : event.sessionId !== ctx.launch.resumeSessionId
            ? "failed"
            : "unverified";
      }
      if (ctx.backendSessionId !== event.sessionId) {
        ctx.backendSessionId = event.sessionId;
        emitSessionEvent(ctx, { type: "session_started", backendSessionId: event.sessionId });
        emitSessionEvent(ctx, {
          type: "session_acquired",
          backendSessionId: event.sessionId,
          acquisition: event.acquisition ?? { status: "unverified", evidence: "none" },
        });
        if (!ctx.configuration) {
          emitSessionEvent(ctx, { type: "configuration_observed", observation: { evidence: "unverified", effective: "unknown" } });
        }
      }
      return;
    case "turn_owner": {
      if (!ctx.activeTurn || !event.receipt.trim()) return;
      if (ctx.activeTurn.terminalOwner && ctx.activeTurn.terminalOwner !== event.receipt) {
        ctx.turnError = driverError(
          "process",
          "terminal_owner_mismatch",
          "Runtime acknowledged a terminal owner that did not match command admission",
        );
        emitSessionEvent(ctx, {
          type: "diagnostic",
          turnId: ctx.activeTurn.turnId,
          severity: "error",
          source: ctx.backend,
          message: "Runtime terminal ownership did not match command admission",
        });
        return;
      }
      ctx.activeTurn.terminalOwner = event.receipt;
      const nativeTurnId = event.nativeTurnId?.trim();
      if (nativeTurnId && nativeTurnId.length <= 512 && /^[A-Za-z0-9._:-]+$/.test(nativeTurnId)) {
        emitSessionEvent(ctx, {
          type: "backend_turn_started",
          turnId: ctx.activeTurn.turnId,
          backendTurnId: nativeTurnId,
        });
      }
      return;
    }
    case "assistant_reasoning_delta":
    case "assistant_message_delta":
      if (turnId && ctx.activeTurn?.turnId === turnId && event.text.length > 0) {
        appendSemanticFragment(
          event.kind === "assistant_message_delta"
            ? ctx.activeTurn.pendingMessage
            : ctx.activeTurn.pendingReasoning,
          event.text,
        );
        if (ctx.launch.streamDeltas) {
          emitSessionEvent(ctx, {
            type: event.kind,
            turnId,
            text: event.text,
          });
        }
        const now = ctx.host.now();
        if (
          ctx.activeTurn.lastWorkHeartbeatAt === null
          || now - ctx.activeTurn.lastWorkHeartbeatAt >= WORK_HEARTBEAT_MIN_INTERVAL_MS
        ) {
          ctx.activeTurn.lastWorkHeartbeatAt = now;
          emitSessionEvent(ctx, { type: "work_heartbeat", turnId });
        }
      }
      return;
    case "assistant_reasoning_completed":
    case "assistant_message_completed":
      if (turnId && ctx.activeTurn?.turnId === turnId) {
        const field = event.kind === "assistant_message_completed" ? "pendingMessage" : "pendingReasoning";
        ctx.activeTurn[field] = emptySemanticAssembler();
        if (event.text.length > 0) {
          const completed = boundedSemanticCompletion(event.text);
          emitSessionEvent(ctx, { type: event.kind, turnId, ...completed });
        }
      }
      return;
    case "tool_call": {
      if (!turnId) {
        ctx.toolLifecycleMismatchCount += 1;
        return;
      }
      if (!startToolUse(ctx, event.callId)) return;
      ctx.toolBoundaryOpen = false;
      const startedCallId = toolCallId(event.callId);
      emitSessionEvent(ctx, {
        type: "tool_started",
        turnId,
        ...(startedCallId ? { callId: startedCallId } : {}),
        name: event.name,
        input: jsonValue(event.input),
      });
      return;
    }
    case "tool_output": {
      if (!turnId) {
        ctx.toolLifecycleMismatchCount += 1;
        return;
      }
      if (!finishToolUse(ctx, event.callId)) return;
      ctx.toolBoundaryOpen = true;
      const finishedCallId = toolCallId(event.callId);
      emitSessionEvent(ctx, {
        type: "tool_finished",
        turnId,
        ...(finishedCallId ? { callId: finishedCallId } : {}),
        name: event.name,
        outcome: event.outcome ?? "unknown",
        ...("output" in event ? { output: jsonValue(event.output) } : {}),
      });
      if (!ctx.toolBoundaryFlushDisabled) void ctx.ops.flushSafeBoundaryQueue();
      return;
    }
    case "compaction_started":
    case "compaction_finished":
    case "review_started":
    case "review_finished":
      if (event.kind === "compaction_started") ctx.compacting = true;
      if (event.kind === "compaction_finished") ctx.compacting = false;
      if (event.kind === "review_started") ctx.reviewing = true;
      if (event.kind === "review_finished") ctx.reviewing = false;
      if (turnId) emitSessionEvent(ctx, { type: event.kind, turnId });
      if (event.kind.endsWith("finished")) void ctx.ops.flushSafeBoundaryQueue();
      return;
    case "input_requested":
      emitSessionEvent(ctx, { type: "input_requested", ...(turnId ? { turnId } : {}), request: event.request });
      return;
    case "input_resolved":
      emitSessionEvent(ctx, { type: "input_resolved", ...(turnId ? { turnId } : {}), requestId: event.requestId });
      return;
    case "internal_progress":
      emitSessionEvent(ctx, { type: "internal_progress", turnId, source: event.source, itemType: event.itemType, payloadBytes: event.payloadBytes });
      return;
    case "runtime_diagnostic":
      emitSessionEvent(ctx, {
        type: "diagnostic",
        turnId,
        severity: event.severity === "error" || event.severity === "warning" || event.severity === "debug"
          ? event.severity
          : "info",
        source: event.source,
        message: scrubDriverErrorMessage(event.message, "Runtime diagnostic"),
      });
      return;
    case "runtime_recovery":
      emitSessionEvent(ctx, {
        type: "recovery",
        turnId,
        stage: event.stage,
        source: event.source,
      });
      return;
    case "runtime_metric":
      if (event.name === "sse_reconnect" && event.increment === 1) {
        ctx.sseReconnectCount += 1;
        emitSessionEvent(ctx, { type: "recovery", turnId, stage: "retrying", source: "transport_reconnect" });
      }
      return;
    case "telemetry": {
      if (event.name === "token_usage") {
        emitSessionEvent(ctx, {
          type: "token_usage",
          turnId,
          source: event.source,
          usage: event.usage,
          ...(event.model !== undefined ? { model: event.model } : {}),
          ...(event.byModel && event.byModel.length > 0 ? { byModel: event.byModel } : {}),
          ...(event.identity ? { identity: event.identity } : {}),
        });
      } else if (event.name === "token_usage_status") {
        emitSessionEvent(ctx, { type: "token_usage_status", turnId, source: event.source, status: event.status });
      } else if (event.name === "context_usage") {
        emitSessionEvent(ctx, {
          type: "context_usage",
          turnId,
          source: event.source,
          used: event.used,
          ...(event.limit !== undefined ? { limit: event.limit } : {}),
        });
      } else {
        emitSessionEvent(ctx, { type: "rate_limits", turnId, source: event.source, quota: event.quota });
      }
      return;
    }
    case "error":
      if (event.scope === "input" || event.scope === "operation" || event.scope === "diagnostic") {
        emitSessionEvent(ctx, {
          type: "diagnostic",
          turnId,
          severity: "warning",
          source: ctx.backend,
          message: scrubDriverErrorMessage(event.message),
        });
        return;
      }
      ctx.toolBoundaryFlushDisabled = true;
      ctx.turnError = driverError(
        event.category ?? "process",
        stableErrorCode(event.code, "runtime_error"),
        event.message,
        event.retryable ?? true,
        event.details,
      );
      emitSessionEvent(ctx, {
        type: "diagnostic",
        turnId,
        severity: "error",
        source: ctx.backend,
        message: scrubDriverErrorMessage(event.message),
      });
      return;
    case "turn_end":
      if (!ctx.activeTurn?.terminalOwner || event.turnOwner !== ctx.activeTurn.terminalOwner) return;
      if (event.outcome === "interrupted") ctx.interruptedTurnId = ctx.activeTurn.turnId;
      ctx.activeTurn.outcome = event.outcome ?? "unknown";
      ctx.activeTurn.stopReason = event.stopReason;
      if (event.pendingContent === "discard") {
        ctx.activeTurn.pendingReasoning = emptySemanticAssembler();
        ctx.activeTurn.pendingMessage = emptySemanticAssembler();
      }
      if (turnId && ctx.activeTurn?.turnId === turnId) {
        const reasoning = finishSemanticAssembler(ctx.activeTurn.pendingReasoning);
        const message = finishSemanticAssembler(ctx.activeTurn.pendingMessage);
        ctx.activeTurn.pendingReasoning = emptySemanticAssembler();
        ctx.activeTurn.pendingMessage = emptySemanticAssembler();
        if (reasoning.text.length > 0) {
          emitSessionEvent(ctx, { type: "assistant_reasoning_completed", turnId, ...reasoning });
        }
        if (message.text.length > 0) {
          emitSessionEvent(ctx, { type: "assistant_message_completed", turnId, ...message });
        }
      }
      flushSessionContent(ctx);
      ctx.ops.completeTurn(event.sessionId, physicalOwner, generation, event.turnOwner);
      return;
  }
}
