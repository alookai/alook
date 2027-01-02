import type {
  AgentDriverError,
  AgentEvent,
  AgentSessionSnapshot,
  BackendId,
  CoreAgentEventPayload,
  InputReference,
  InputReturnEvidence,
} from "../contract.js";
import { scrubDriverErrorMessage } from "../internal/errors.js";
import {
  driverError,
  emptySemanticAssembler,
  finishSemanticAssembler,
  isTurnBoundaryBeforeAcceptanceCode,
  metricNow,
  metricValue,
  toolCallId,
} from "./logical-session-types.js";
import type { LogicalSessionContext, QueuedCommand } from "./logical-session-types.js";

export function emitSessionEvent<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  payload: CoreAgentEventPayload,
): void {
  if (payload.type === "session_acquired") ctx.acquisition = payload.acquisition;
  if (payload.type === "configuration_observed") ctx.configuration = payload.observation;
  const at = metricNow(ctx.host);
  if (payload.type === "model_observed" && payload.attribution.scope === "root" && payload.observation.source !== "aggregate") {
    ctx.observedModel = { ...payload.observation, observedAt: at };
  }
  if (payload.type === "command_accepted" || payload.type === "command_failed") {
    const admittedAt = ctx.commandAdmittedAt.get(payload.commandId);
    if (admittedAt !== undefined) {
      ctx.commandAdmittedAt.delete(payload.commandId);
      ctx.commandAdmissionCount += 1;
      ctx.commandAdmissionLatencyTotalMs += Math.max(0, at - admittedAt);
    }
  }
  const event = {
    ...payload,
    sequence: ++ctx.eventSequence,
    sessionInstanceId: ctx.sessionInstanceId,
    at,
  } as AgentEvent<Specs, Id>;
  ctx.eventQueue.push(event, payload.type === "session_closed");
  if (payload.type === "command_accepted") {
    const record = ctx.latestCommands.get(payload.commandId);
    if (record) {
      record.admitted = true;
      for (const evidence of record.observations) {
        emitSessionEvent(ctx, {
          type: "input_observed",
          input: { commandId: payload.commandId, attemptId: record.attemptId },
          evidence,
        });
      }
      if (record.pendingReturn) {
        returnCommandInput(
          ctx,
          { commandId: payload.commandId, attemptId: record.attemptId },
          record.pendingReturn.evidence,
          record.pendingReturn.reason,
          record.pendingReturn.retryable,
        );
      }
    }
  } else if (payload.type === "command_failed") {
    markCommandRetryableFailure(ctx, payload.commandId, payload.error.code, payload.error.retryable);
  }
}

export function returnCommandInput<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  input: InputReference,
  evidence: InputReturnEvidence,
  reason: string,
  retryable: boolean,
): void {
  const record = ctx.commands.get(JSON.stringify([input.commandId, input.attemptId]));
  if (!record || record.returned || ctx.latestCommands.get(input.commandId) !== record) return;
  if (!record.admitted) {
    record.pendingReturn = { evidence, reason, retryable };
    return;
  }
  record.returned = true;
  record.pendingReturn = undefined;
  if (ctx.activeTurn) ctx.activeTurn.commandIds = ctx.activeTurn.commandIds.filter((id) => id !== input.commandId);
  emitSessionEvent(ctx, {
    type: "command_returned",
    input,
    message: record.message,
    ordinal: record.ordinal,
    evidence,
    reason: scrubDriverErrorMessage(reason),
    retryable,
  });
}

function markCommandRetryableFailure<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  commandId: string,
  code: string,
  retryable = false,
): void {
  if (!retryable && !isTurnBoundaryBeforeAcceptanceCode(code)) return;
  const record = ctx.latestCommands.get(commandId);
  if (record && !record.admitted) record.retryableFailure = true;
}

export function recordQueueDwell<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  item: QueuedCommand,
): void {
  ctx.queueDwellCount += 1;
  ctx.queueDwellTotalMs += Math.max(0, metricNow(ctx.host) - item.queuedAt);
}

export function failQueuedCommands<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  category: AgentDriverError["category"],
  code: string,
  message: string,
): void {
  const error = driverError(category, code, message);
  for (const item of ctx.queued.splice(0)) {
    recordQueueDwell(ctx, item);
    emitSessionEvent(ctx, { type: "command_failed", scope: "turn", commandId: item.message.id, error });
  }
}

export function flushSessionContent<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
): void {
  if (ctx.sessionContentTimer) clearTimeout(ctx.sessionContentTimer);
  ctx.sessionContentTimer = undefined;
  for (const [kind, buffer] of [
    ["assistant_reasoning_completed", ctx.sessionReasoning],
    ["assistant_message_completed", ctx.sessionMessage],
  ] as const) {
    const completion = finishSemanticAssembler(buffer);
    if (completion.text) {
      emitSessionEvent(ctx, { type: "activity", attribution: { scope: "session" }, kind, ...completion });
    }
  }
  ctx.sessionMessage = emptySemanticAssembler();
  ctx.sessionReasoning = emptySemanticAssembler();
}

function outstandingToolUseCount<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
): number {
  return ctx.anonymousOutstandingToolUses + ctx.outstandingToolCallIds.size;
}

export function startToolUse<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  rawCallId?: string,
): boolean {
  const callId = toolCallId(rawCallId);
  if (!callId) {
    ctx.anonymousOutstandingToolUses += 1;
    return true;
  }
  if (ctx.outstandingToolCallIds.has(callId)) {
    ctx.toolLifecycleMismatchCount += 1;
    return false;
  }
  ctx.outstandingToolCallIds.add(callId);
  return true;
}

export function finishToolUse<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  rawCallId?: string,
): boolean {
  const callId = toolCallId(rawCallId);
  if (!callId) {
    if (ctx.anonymousOutstandingToolUses === 0) {
      ctx.toolLifecycleMismatchCount += 1;
      return false;
    }
    ctx.anonymousOutstandingToolUses -= 1;
    return true;
  }
  if (!ctx.outstandingToolCallIds.delete(callId)) {
    ctx.toolLifecycleMismatchCount += 1;
    return false;
  }
  return true;
}

export function clearOutstandingToolUses<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
): void {
  ctx.anonymousOutstandingToolUses = 0;
  ctx.outstandingToolCallIds.clear();
}

function computeDeliveryPhase<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
): AgentSessionSnapshot["diagnostics"]["deliveryPhase"] {
  if (ctx.state === "stopping" || ctx.state === "closed") return "idle";
  if (ctx.turnAdmission) return "admission_wait";
  if (ctx.steeringDeliveries.size > 0 || ctx.safeBoundaryDelivery) return "steering";
  if (ctx.behavior.midTurnDelivery === "next_turn_queue" && ctx.queued.length > 0) return "next_turn_queued";
  if (ctx.compacting) return "compacting";
  if (ctx.reviewing) return "reviewing";
  if (outstandingToolUseCount(ctx) > 0) return "tool_wait";
  if (ctx.activeTurn) return "working";
  return "idle";
}

export function buildSessionSnapshot<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
): AgentSessionSnapshot {
  return {
    ...(ctx.activity ? { activity: ctx.activity } : {}),
    ...(ctx.acquisition ? { acquisition: ctx.acquisition } : {}),
    ...(ctx.configuration ? { configuration: ctx.configuration } : {}),
    ...(ctx.observedModel ? { observedModel: { ...ctx.observedModel } } : {}),
    sessionInstanceId: ctx.sessionInstanceId,
    state: ctx.state === "idle" && ctx.activity && ctx.activity.status === "running" ? "working" : ctx.state,
    backendSessionId: ctx.backendSessionId,
    activeTurn: ctx.activeTurn
      ? { turnId: ctx.activeTurn.turnId, commandIds: ctx.activeTurn.commandIds }
      : undefined,
    queuedCommands: ctx.queued.map(({ message }) => ({
      commandId: message.id,
      kind: message.kind,
    })),
    lastEventSequence: ctx.eventSequence,
    diagnostics: {
      deliveryPhase: computeDeliveryPhase(ctx),
      turnSilence: ctx.turnSilence,
      metrics: {
        physicalOpenCount: metricValue(ctx.physicalOpenCount),
        turnCount: metricValue(ctx.turnCount),
        commandAdmissionCount: metricValue(ctx.commandAdmissionCount),
        commandAdmissionLatencyTotalMs: metricValue(ctx.commandAdmissionLatencyTotalMs),
        queueDwellCount: metricValue(ctx.queueDwellCount),
        queueDwellTotalMs: metricValue(ctx.queueDwellTotalMs),
        sseReconnectCount: metricValue(ctx.sseReconnectCount),
        outstandingToolUses: outstandingToolUseCount(ctx),
        anonymousOutstandingToolUses: metricValue(ctx.anonymousOutstandingToolUses),
        toolLifecycleMismatchCount: metricValue(ctx.toolLifecycleMismatchCount),
        resumeOutcome: ctx.resumeOutcome,
        terminalOwnerKind: ctx.adapter.execution.terminalOwnership,
      },
    },
  };
}
