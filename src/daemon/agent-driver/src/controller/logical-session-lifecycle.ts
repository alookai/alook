import type {
  AgentDriverError,
  AgentSessionResult,
  AgentTurnResult,
  BackendId,
  HostCleanupResult,
  InterruptResult,
  PreparedExecutionResource,
  RuntimeSettingsUpdate,
  RuntimeSettingsUpdateResult,
  StopInput,
  StopReceipt,
} from "../contract.js";
import type { LaneAdmission } from "../internal/adapter.js";
import { driverError } from "./logical-session-types.js";
import type { LogicalSessionContext, TurnAdmission } from "./logical-session-types.js";
import {
  clearOutstandingToolUses,
  emitSessionEvent,
  failQueuedCommands,
  flushSessionContent,
} from "./logical-session-events.js";
import {
  cleanupHostResource,
  enterStopping,
  settleLaneStop,
} from "./logical-session-lane.js";
import {
  failSafeBoundaryDelivery,
  failSteeringDeliveries,
} from "./logical-session-steering.js";

function failTurnAdmission<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  category: AgentDriverError["category"],
  code: string,
  message: string,
): void {
  failTurnAdmissionWithError(ctx, driverError(category, code, message));
}

export function failTurnAdmissionWithError<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  error: AgentDriverError,
): void {
  const admission = ctx.turnAdmission;
  if (!admission || admission.finalized) return;
  admission.finalized = true;
  admission.pendingEvents.length = 0;
  if (ctx.turnAdmission === admission) ctx.turnAdmission = undefined;
  for (const message of admission.messages) {
    emitSessionEvent(ctx, { type: "command_failed", scope: "turn", commandId: message.id, turnId: admission.turnId, error });
  }
}

export function acceptSessionTurnAdmission<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  admission: TurnAdmission,
  laneAdmission: LaneAdmission,
): void {
  if (!laneAdmission.ok) throw new Error(laneAdmission.error ?? laneAdmission.reason);
  const receipt = laneAdmission.receipt.trim();
  if (!receipt) throw new Error("runtime admitted a command without a terminal receipt");
  const active = ctx.activeTurn;
  if (!active || active.turnId !== admission.turnId) {
    throw new Error("runtime admitted a command for a stale turn");
  }
  if (active.terminalOwner && active.terminalOwner !== receipt) {
    throw new Error("runtime admission receipt did not match the prepared terminal owner");
  }
  active.terminalOwner = receipt;
  admission.finalized = true;
  admission.accepted = true;
  if (ctx.turnAdmission === admission) ctx.turnAdmission = undefined;
  ctx.state = "working";
  ctx.turnCount += 1;
  for (const message of admission.messages) {
    emitSessionEvent(ctx, {
      type: "command_accepted",
      commandId: message.id,
      turnId: admission.turnId,
      delivery: admission.delivery,
    });
  }
  emitSessionEvent(ctx, {
    type: "turn_started",
    turnId: admission.turnId,
    commandIds: admission.messages.map((message) => message.id),
  });
  for (const pending of admission.pendingEvents.splice(0)) {
    ctx.ops.onAdapterEvent(pending.event, pending.physicalOwner, pending.generation);
  }
}

export function completeSessionTurn<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  sessionId?: string,
  physicalOwner = ctx.lane,
  generation = ctx.lifecycleGeneration,
  terminalOwner?: string,
): void {
  const active = ctx.activeTurn;
  if (!active) {
    return;
  }
  if (!active.terminalOwner || terminalOwner !== active.terminalOwner) return;
  failTurnAdmission(
    ctx,
    "cancelled",
    "turn_completed_before_command_acceptance",
    "Turn completed before command acceptance",
  );
  failSafeBoundaryDelivery(
    ctx,
    "cancelled",
    "turn_completed_before_command_acceptance",
    "Turn completed before command acceptance",
  );
  failSteeringDeliveries(
    ctx,
    "cancelled",
    "turn_completed_before_command_acceptance",
    "Turn completed before command acceptance",
    active,
  );
  // Purge any un-flushed steer_only messages (e.g. safe_boundary_queue) before
  // startNextQueued() can launch an untracked ghost turn.
  for (let i = ctx.queued.length - 1; i >= 0; i -= 1) {
    const queued = ctx.queued[i]!;
    if (queued.message.delivery !== "steer_only") continue;
    ctx.queued.splice(i, 1);
    ctx.commandAdmittedAt.delete(queued.message.id);
    emitSessionEvent(ctx, {
      type: "command_failed",
      scope: "input",
      commandId: queued.message.id,
      turnId: active.turnId,
      error: driverError("cancelled", "turn_completed_before_command_acceptance", "Turn completed before command acceptance"),
    });
  }
  if (sessionId && ctx.backendSessionId !== sessionId) {
    ctx.backendSessionId = sessionId;
    emitSessionEvent(ctx, { type: "session_started", backendSessionId: sessionId });
  }
  const result: AgentTurnResult = ctx.interruptedTurnId === active.turnId
    ? { outcome: "interrupted", backendSessionId: ctx.backendSessionId }
    : ctx.turnError
      ? { outcome: "failed", backendSessionId: ctx.backendSessionId, error: ctx.turnError }
      : active.outcome === "success"
        ? { outcome: "success", backendSessionId: ctx.backendSessionId ?? "" }
        : active.outcome === "failed"
          ? {
            outcome: "failed",
            backendSessionId: ctx.backendSessionId,
            error: driverError(
              "process",
              active.stopReason ? `native_${active.stopReason}` : "native_execution_failed",
              active.stopReason ? `Native execution stopped (${active.stopReason})` : "Native execution failed",
            ),
          }
          : { outcome: "unknown", backendSessionId: ctx.backendSessionId };
  emitSessionEvent(ctx, {
    type: "turn_completed",
    turnId: active.turnId,
    commandIds: active.commandIds,
    result: { ...result, ...(active.stopReason ? { stopReason: active.stopReason } : {}) },
  });
  if (physicalOwner) {
    ctx.closedLaneTombstone = {
      sessionInstanceId: ctx.sessionInstanceId,
      localTurnId: active.turnId,
      commandIds: active.commandIds,
      terminalOwner: active.terminalOwner,
      physicalOwner,
      generation,
      state: "closed",
    };
  }
  ctx.activeTurn = undefined;
  ctx.turnError = undefined;
  ctx.interruptedTurnId = undefined;
  clearOutstandingToolUses(ctx);
  ctx.compacting = false;
  ctx.reviewing = false;
  ctx.toolBoundaryOpen = true;
  ctx.toolBoundaryFlushDisabled = false;
  ctx.state = "idle";
  if (ctx.adapter.execution.lifetime === "turn") {
    ctx.processTurnEnded = true;
  } else {
    void Promise.resolve()
      .then(() => ctx.safeBoundaryFlush)
      .then(() => ctx.settingsUpdateTail)
      .then(() => ctx.ops.startNextQueued());
  }
}

export function updateSessionSettings<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  input: RuntimeSettingsUpdate,
): Promise<RuntimeSettingsUpdateResult> {
  if (ctx.state === "closed" || ctx.state === "stopping" || ctx.finishing) {
    return Promise.resolve({
      status: "failed",
      error: driverError("process", "settings_session_closed", "Runtime session is closed", true),
    });
  }
  ctx.settingsUpdatePending = true;
  const operation = ctx.settingsUpdateTail.then(async (): Promise<RuntimeSettingsUpdateResult> => {
    if (!ctx.lane?.updateSettings) return { status: "unsupported" };
    try {
      const result = await ctx.lane.updateSettings(input);
      if (input.model !== undefined && (result.status === "applied" || result.status === "acknowledged")) {
        ctx.observedModel = undefined;
      }
      const observation = result.status === "applied" && result.observed
        ? {
            evidence: "observed" as const,
            effective: "next_turn" as const,
            reasoningEffort: result.observed.reasoningEffort,
            ...(result.observed.model ? { model: result.observed.model } : {}),
          }
        : result.status === "applied" || result.status === "acknowledged"
          ? { evidence: "acknowledged" as const, effective: result.status === "acknowledged" ? result.effective : "unknown" as const }
          : { evidence: result.status === "unsupported" ? "unsupported" as const : "refused" as const, effective: "unknown" as const };
      emitSessionEvent(ctx, { type: "configuration_observed", observation });
      return result.status === "applied" && !result.observed ? { status: "acknowledged", effective: "unknown" } : result;
    } catch (error) {
      return {
        status: "failed",
        error: driverError("process", "settings_update_failed", String(error), true),
      };
    }
  });
  const tail = operation.then(() => {
    if (ctx.settingsUpdateTail === tail) {
      ctx.settingsUpdatePending = false;
      void ctx.ops.startNextQueued();
    }
  });
  ctx.settingsUpdateTail = tail;
  return operation;
}

export async function interruptSessionTurn<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  input: { readonly requestId: string; readonly reason: string },
): Promise<InterruptResult> {
  if (ctx.state === "closed" || ctx.state === "stopping" || ctx.finishing) return { status: "closed" };
  if (!ctx.activeTurn || !ctx.lane) return { status: "not_running" };
  const turnId = ctx.activeTurn.turnId;
  ctx.interruptedTurnId = turnId;
  try {
    const accepted = await ctx.lane.interrupt(input);
    if (!accepted) {
      if (ctx.interruptedTurnId === turnId) ctx.interruptedTurnId = undefined;
      return { status: "not_running" };
    }
    return { status: "accepted", requestId: input.requestId, turnId };
  } catch (error) {
    if (ctx.interruptedTurnId === turnId) ctx.interruptedTurnId = undefined;
    return {
      status: "failed",
      error: driverError("process", "interrupt_failed", String(error), true),
    };
  }
}

export async function stopSessionWithRelease<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  input: StopInput,
  releaseReason: "requested_stop" | "consumer_closed",
): Promise<StopReceipt> {
  if (ctx.terminalResult) return { status: "closed", result: ctx.terminalResult };
  if (ctx.state === "stopping" || ctx.finishing) {
    return { status: "already_stopping", requestId: enterStopping(ctx) };
  }
  const stopRequestId = enterStopping(ctx);
  failTurnAdmission(ctx, "cancelled", "session_stopping", "Session is stopping");
  failSafeBoundaryDelivery(ctx, "cancelled", "session_stopping", "Session is stopping");
  failSteeringDeliveries(ctx, "cancelled", "session_stopping", "Session is stopping");
  failQueuedCommands(ctx, "cancelled", "session_stopping", "Session is stopping");
  let forced = false;
  let stopFailure: AgentDriverError | undefined;
  const lane = ctx.lane;
  if (lane) {
    const settlement = await settleLaneStop(ctx, lane, input.reason, input.forceAfterMs);
    forced = settlement.forced;
    stopFailure = settlement.status === "failed" ? settlement.error : undefined;
  }
  if (stopFailure) {
    const error = stopFailure;
    await finishSession(
      ctx,
      (cleanup) => ({
        outcome: "forced",
        requested: true,
        backendSessionId: ctx.backendSessionId,
        error,
        cleanup,
      }),
      releaseReason,
    );
    return { status: "failed", error };
  } else if (forced) {
    await finishSession(
      ctx,
      (cleanup) => ({
        outcome: "forced",
        requested: true,
        backendSessionId: ctx.backendSessionId,
        error: driverError("timeout", "force_stop_deadline", "Runtime did not stop before the force deadline"),
        cleanup,
      }),
      releaseReason,
    );
  } else {
    await finishSession(
      ctx,
      (cleanup) => ({
        outcome: "stopped",
        requested: true,
        backendSessionId: ctx.backendSessionId,
        cleanup,
      }),
      releaseReason,
    );
  }
  return { status: "accepted", requestId: stopRequestId };
}

export async function finishSession<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  buildResult: (cleanup: HostCleanupResult) => AgentSessionResult,
  releaseReason: Parameters<PreparedExecutionResource["release"]>[0]["reason"],
): Promise<void> {
  if (ctx.terminalResult) return;
  if (!ctx.finishPromise) {
    ctx.finishing = true;
    enterStopping(ctx);
    ctx.finishPromise = (async () => {
      failTurnAdmission(
        ctx,
        "cancelled",
        "session_closed",
        "Session closed before command acceptance",
      );
      failSafeBoundaryDelivery(
        ctx,
        "cancelled",
        "session_closed",
        "Session closed before command acceptance",
      );
      failSteeringDeliveries(
        ctx,
        "cancelled",
        "session_closed",
        "Session closed before command acceptance",
      );
      failQueuedCommands(ctx, "cancelled", "session_closed", "Session closed before command acceptance");
      if (ctx.activeTurn) {
        const active = ctx.activeTurn;
        const interrupted = releaseReason === "requested_stop"
          || releaseReason === "consumer_closed"
          || ctx.interruptedTurnId === active.turnId;
        const error = ctx.turnError ?? driverError(
          interrupted ? "cancelled" : "process",
          interrupted ? "turn_interrupted" : "session_closed",
          interrupted ? "Turn interrupted by session stop" : "Session closed before turn completion",
          !interrupted,
        );
        emitSessionEvent(ctx, {
          type: "turn_completed",
          turnId: active.turnId,
          commandIds: active.commandIds,
          result: interrupted
            ? { outcome: "interrupted", backendSessionId: ctx.backendSessionId ?? "" }
            : { outcome: "failed", backendSessionId: ctx.backendSessionId, error },
        });
        ctx.activeTurn = undefined;
        ctx.interruptedTurnId = undefined;
      }
      const hostCleanup = await cleanupHostResource(ctx, releaseReason);
      const cleanup = hostCleanup.status === "failed" || hostCleanup.status === "timed_out"
        ? hostCleanup
        : ctx.laneCleanupFailure ?? hostCleanup;
      const result = buildResult(cleanup);
      ctx.terminalResult = result;
      flushSessionContent(ctx);
      ctx.state = "closed";
      emitSessionEvent(ctx, { type: "session_closed", result });
      ctx.eventQueue.close();
      ctx.resolveClosed(result);
      ctx.finishing = false;
    })();
  }
  await ctx.finishPromise;
}

export async function failSessionBufferOverflow<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
): Promise<void> {
  if (ctx.terminalResult || ctx.finishing) return;
  const error = driverError("buffer_overflow", "event_buffer_overflow", "Event buffer exceeded 4 MiB");
  enterStopping(ctx);
  const lane = ctx.lane;
  if (lane) await settleLaneStop(ctx, lane, "event_buffer_overflow", 0);
  emitSessionEvent(ctx, { type: "session_failed", error });
  await finishSession(
    ctx,
    (cleanup) => ({ outcome: "crashed", requested: false, exitCode: null, signal: null, error, cleanup }),
    "crash",
  );
}
