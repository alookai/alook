import type {
  AgentDriverError,
  AgentMessage,
  BackendId,
  DeliveryReceipt,
} from "../contract.js";
import {
  driverError,
  isTurnBoundaryBeforeAcceptanceCode,
  QUEUED_BATCH_SEPARATOR,
  StructuredLaneAdmissionError,
  takeBatch,
} from "./logical-session-types.js";
import type {
  ActiveTurn,
  LogicalSessionContext,
  SafeBoundaryDelivery,
  SteeringDelivery,
} from "./logical-session-types.js";
import {
  emitSessionEvent,
  recordQueueDwell,
} from "./logical-session-events.js";

function isSessionClosing<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
): boolean {
  return ctx.state === "closed" || ctx.state === "stopping" || ctx.finishing;
}

export async function prepareBatchForDelivery<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  messages: readonly AgentMessage[],
  delivery: "prompt" | "steer",
): Promise<AgentMessage[]> {
  const hook = ctx.host.prepareDeliveryBatch;
  if (!hook) return [...messages];
  try {
    return [...await hook(messages, { delivery })];
  } catch {
    return [...messages];
  }
}

function canFlushSafeBoundaryQueue<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
): boolean {
  return ctx.state === "working"
    && ctx.behavior.midTurnDelivery === "safe_boundary_queue"
    && ctx.toolBoundaryOpen
    && !ctx.toolBoundaryFlushDisabled
    && !ctx.compacting
    && !ctx.reviewing
    && ctx.activeTurn !== undefined
    && ctx.lane !== null
    && ctx.queued.length > 0
    && ctx.queued[0]!.message.delivery !== "next_turn";
}

export function flushSafeBoundaryQueue<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
): Promise<void> {
  if (ctx.safeBoundaryFlush) return ctx.safeBoundaryFlush;
  if (!canFlushSafeBoundaryQueue(ctx)) return Promise.resolve();
  ctx.safeBoundaryFlush = drainSafeBoundaryQueue(ctx).finally(() => {
    ctx.safeBoundaryFlush = undefined;
    if (canFlushSafeBoundaryQueue(ctx)) void flushSafeBoundaryQueue(ctx);
    else if (ctx.state === "idle" && ctx.queued.length > 0) void ctx.ops.startNextQueued();
  });
  return ctx.safeBoundaryFlush;
}

async function drainSafeBoundaryQueue<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
): Promise<void> {
  while (canFlushSafeBoundaryQueue(ctx)) {
    const items = takeBatch(ctx.queued, (entry) => entry.message, { stopAtNextTurn: true });
    if (items.length === 0) return;
    const activeTurn = ctx.activeTurn!;
    const delivery: SafeBoundaryDelivery = { items, activeTurn, submitted: false, finalized: false };
    ctx.safeBoundaryDelivery = delivery;
    const rawMessages = items.map((item) => item.message);
    const messages = ctx.host.prepareDeliveryBatch
      ? await prepareBatchForDelivery(ctx, rawMessages, "steer")
      : rawMessages;
    if (delivery.finalized || ctx.activeTurn !== activeTurn || isSessionClosing(ctx)) {
      if (ctx.safeBoundaryDelivery === delivery) ctx.safeBoundaryDelivery = undefined;
      return;
    }
    if (messages.length === 0) {
      delivery.finalized = true;
      for (const item of items) {
        recordQueueDwell(ctx, item);
        ctx.commandAdmittedAt.delete(item.message.id);
      }
      if (ctx.safeBoundaryDelivery === delivery) ctx.safeBoundaryDelivery = undefined;
      continue;
    }
    const keptIds = new Set(messages.map((message) => message.id));
    const text = messages.map((message) => message.text).join(QUEUED_BATCH_SEPARATOR);
    delivery.submitted = true;
    try {
      await ctx.ops.sendLane(text, "busy", messages);
    } catch (error) {
      if (error instanceof StructuredLaneAdmissionError && error.code === "runtime_busy") {
        if (delivery.finalized || ctx.activeTurn !== activeTurn || isSessionClosing(ctx)) {
          return;
        }
        delivery.finalized = true;
        const busyError = driverError("process", "runtime_busy", error.message, true);
        const retained = items.filter((item) => {
          if (!keptIds.has(item.message.id)) return false;
          if (item.message.delivery === "steer_only") {
            recordQueueDwell(ctx, item);
            ctx.commandAdmittedAt.delete(item.message.id);
            emitSessionEvent(ctx, {
              type: "command_failed",
              scope: "input",
              commandId: item.message.id,
              turnId: activeTurn.turnId,
              error: busyError,
            });
            return false;
          }
          return true;
        });
        if (retained.length > 0) ctx.queued.unshift(...retained);
        ctx.toolBoundaryFlushDisabled = true;
        return;
      }
      if (!delivery.finalized) {
        delivery.finalized = true;
        const failure = driverError("process", "delivery_failed", String(error), true);
        for (const item of items) {
          recordQueueDwell(ctx, item);
          if (!keptIds.has(item.message.id)) {
            ctx.commandAdmittedAt.delete(item.message.id);
            continue;
          }
          emitSessionEvent(ctx, {
            type: "command_failed",
            scope: "input",
            commandId: item.message.id,
            turnId: activeTurn.turnId,
            error: failure,
          });
        }
      }
      continue;
    } finally {
      if (ctx.safeBoundaryDelivery === delivery) ctx.safeBoundaryDelivery = undefined;
    }
    if (delivery.finalized) continue;
    delivery.finalized = true;
    for (const item of items) {
      recordQueueDwell(ctx, item);
      if (!keptIds.has(item.message.id)) {
        ctx.commandAdmittedAt.delete(item.message.id);
        continue;
      }
      activeTurn.commandIds.push(item.message.id);
      emitSessionEvent(ctx, {
        type: "command_accepted",
        commandId: item.message.id,
        turnId: activeTurn.turnId,
        delivery: "steer",
      });
    }
  }
}

export function failSafeBoundaryDelivery<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  category: AgentDriverError["category"],
  code: string,
  message: string,
): void {
  const delivery = ctx.safeBoundaryDelivery;
  if (!delivery || delivery.finalized) return;
  delivery.finalized = true;
  if (ctx.safeBoundaryDelivery === delivery) ctx.safeBoundaryDelivery = undefined;
  const retryable = isTurnBoundaryBeforeAcceptanceCode(code);
  const error = driverError(category, code, message, retryable);
  if (code === "turn_completed_before_command_acceptance" && !delivery.submitted) {
    const requeued = delivery.items.filter((item) => {
      if (item.message.delivery !== "steer_only") return true;
      emitSessionEvent(ctx, {
        type: "command_failed",
        scope: "input",
        commandId: item.message.id,
        turnId: delivery.activeTurn.turnId,
        error,
      });
      return false;
    });
    if (requeued.length > 0) ctx.queued.unshift(...requeued);
    return;
  }
  for (const item of delivery.items) {
    emitSessionEvent(ctx, {
      type: "command_failed",
      scope: "input",
      commandId: item.message.id,
      turnId: delivery.activeTurn.turnId,
      error,
    });
  }
}

export async function deliverSteer<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  message: AgentMessage,
  activeTurn: ActiveTurn,
): Promise<DeliveryReceipt> {
  let resolveReceipt!: (receipt: DeliveryReceipt) => void;
  const settled = new Promise<DeliveryReceipt>((resolve) => { resolveReceipt = resolve; });
  let rejectCancellation!: (error: AgentDriverError) => void;
  const cancellation = new Promise<never>((_resolve, reject) => { rejectCancellation = reject; });
  const delivery: SteeringDelivery = {
    message,
    activeTurn,
    finalized: false,
    resolve: resolveReceipt,
    cancellation,
    cancel(error) {
      rejectCancellation(error);
    },
  };
  ctx.steeringDeliveries.add(delivery);
  ctx.pendingSteers.push(delivery);
  scheduleSteerFlush(ctx, activeTurn);
  try {
    return await Promise.race([settled, cancellation]);
  } catch (error) {
    const failure = delivery.failure ?? (typeof error === "object" && error !== null && "category" in error
      ? error as AgentDriverError
      : driverError("process", "delivery_failed", String(error), true));
    if (!delivery.finalized) {
      delivery.finalized = true;
      emitSessionEvent(ctx, { type: "command_failed", scope: "input", commandId: message.id, turnId: activeTurn.turnId, error: failure });
    }
    return { status: "rejected", reason: "runtime_unavailable", error: failure };
  } finally {
    ctx.steeringDeliveries.delete(delivery);
  }
}

function scheduleSteerFlush<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  activeTurn: ActiveTurn,
): void {
  if (ctx.pendingSteerFlushTurn === activeTurn) return;
  ctx.pendingSteerFlushTurn = activeTurn;
  void ctx.ops.enqueueLaneAdmission(async () => {
    if (ctx.pendingSteerFlushTurn === activeTurn) ctx.pendingSteerFlushTurn = undefined;
    while (ctx.pendingSteers.length > 0 && ctx.pendingSteers[0]!.finalized) {
      ctx.pendingSteers.shift();
    }
    const batch = takeBatch(
      ctx.pendingSteers,
      (entry) => entry.message,
      { predicate: (entry) => !entry.finalized && entry.activeTurn === activeTurn },
    );
    if (batch.length === 0) return;
    let deferredToQueue = false;
    try {
      if (ctx.activeTurn !== activeTurn || batch.every((entry) => entry.finalized)) {
        throw driverError(
          "cancelled",
          "turn_closed_before_command_acceptance",
          "Turn closed before command acceptance",
        );
      }
      const rawMessages = batch.map((entry) => entry.message);
      const messages = ctx.host.prepareDeliveryBatch
        ? await prepareBatchForDelivery(ctx, rawMessages, "steer")
        : rawMessages;
      if (ctx.activeTurn !== activeTurn || isSessionClosing(ctx) || batch.every((entry) => entry.finalized)) {
        throw driverError(
          "cancelled",
          "turn_closed_before_command_acceptance",
          "Turn closed before command acceptance",
        );
      }
      const keptIds = new Set(messages.map((msg) => msg.id));
      const keptEntries: SteeringDelivery[] = [];
      for (const entry of batch) {
        if (keptIds.has(entry.message.id)) {
          keptEntries.push(entry);
        } else if (!entry.finalized) {
          entry.finalized = true;
          ctx.commandAdmittedAt.delete(entry.message.id);
          entry.resolve({ status: "skipped", commandId: entry.message.id });
        }
      }
      if (messages.length === 0) return;
      const text = messages.map((msg) => msg.text).join(QUEUED_BATCH_SEPARATOR);
      await ctx.ops.sendLane(text, "busy", messages);
      if (ctx.activeTurn !== activeTurn || isSessionClosing(ctx) || batch.every((entry) => entry.finalized)) {
        throw driverError(
          "cancelled",
          "turn_closed_before_command_acceptance",
          "Turn closed before command acceptance",
        );
      }
      for (const entry of keptEntries) {
        if (entry.finalized) continue;
        entry.finalized = true;
        activeTurn.commandIds.push(entry.message.id);
        emitSessionEvent(ctx, { type: "command_accepted", commandId: entry.message.id, turnId: activeTurn.turnId, delivery: "steer" });
        entry.resolve({ status: "accepted", delivery: "steer", commandId: entry.message.id, turnId: activeTurn.turnId });
      }
    } catch (error) {
      if (
        ctx.activeTurn === activeTurn
        && error instanceof StructuredLaneAdmissionError
        && error.code === "runtime_busy"
      ) {
        deferredToQueue = true;
        for (const entry of batch) {
          if (entry.finalized) continue;
          entry.finalized = true;
          if (entry.message.delivery === "steer_only") {
            ctx.commandAdmittedAt.delete(entry.message.id);
            entry.resolve({ status: "rejected", reason: "not_running" });
          } else {
            entry.resolve(ctx.ops.queueCommand(entry.message, "runtime_busy"));
          }
        }
        // Preserve strict FIFO: move any remaining pending steers for this turn behind the queued batch.
        while (ctx.pendingSteers.length > 0 && ctx.pendingSteers[0]!.activeTurn === activeTurn) {
          const remaining = ctx.pendingSteers.shift()!;
          if (remaining.finalized) continue;
          remaining.finalized = true;
          if (remaining.message.delivery === "steer_only") {
            ctx.commandAdmittedAt.delete(remaining.message.id);
            remaining.resolve({ status: "rejected", reason: "not_running" });
          } else {
            remaining.resolve(ctx.ops.queueCommand(remaining.message, "runtime_busy"));
          }
        }
        return;
      }
      for (const entry of batch) {
        const failure = entry.failure ?? (typeof error === "object" && error !== null && "category" in error
          ? error as AgentDriverError
          : driverError("process", "delivery_failed", String(error), true));
        if (!entry.finalized) {
          entry.finalized = true;
          emitSessionEvent(ctx, { type: "command_failed", scope: "input", commandId: entry.message.id, turnId: activeTurn.turnId, error: failure });
        }
        entry.resolve({ status: "rejected", reason: "runtime_unavailable", error: failure });
      }
    } finally {
      if (
        !deferredToQueue
        && ctx.activeTurn === activeTurn
        && ctx.pendingSteers.some((entry) => !entry.finalized && entry.activeTurn === activeTurn)
      ) {
        scheduleSteerFlush(ctx, activeTurn);
      }
    }
  });
}

export function failSteeringDeliveries<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  category: AgentDriverError["category"],
  code: string,
  message: string,
  activeTurn?: ActiveTurn,
): void {
  const error = driverError(category, code, message);
  for (const delivery of ctx.steeringDeliveries) {
    if (activeTurn && delivery.activeTurn !== activeTurn) continue;
    if (delivery.finalized) continue;
    delivery.finalized = true;
    delivery.failure = error;
    emitSessionEvent(ctx, {
      type: "command_failed",
      scope: "input",
      commandId: delivery.message.id,
      turnId: delivery.activeTurn.turnId,
      error,
    });
    delivery.cancel(error);
  }
}
