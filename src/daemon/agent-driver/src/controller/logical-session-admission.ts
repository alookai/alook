import type {
  AgentMessage,
  BackendId,
  DeliveryReceipt,
} from "../contract.js";
import type { LaneAdmission } from "../internal/adapter.js";
import {
  formatSpawnFailureMessage,
  getSpawnFailureDetails,
  isDefinitiveSpawnErrno,
  toSpawnFailureJsonDetails,
} from "../internal/kill-tree.js";
import {
  driverError,
  emptySemanticAssembler,
  metricNow,
  QUEUED_BATCH_SEPARATOR,
  SpawnStartFailureError,
  StructuredLaneAdmissionError,
  takeBatch,
  TransientStartFailureError,
} from "./logical-session-types.js";
import type {
  CommandRecord,
  LogicalSessionContext,
  QueuedCommand,
  SessionState,
  TurnAdmission,
} from "./logical-session-types.js";
import {
  emitSessionEvent,
  recordQueueDwell,
} from "./logical-session-events.js";
import {
  isStartCurrent,
  openPhysicalLane,
  settleLaneStop,
} from "./logical-session-lane.js";
import {
  deliverSteer,
  flushSafeBoundaryQueue,
  prepareBatchForDelivery,
} from "./logical-session-steering.js";
import {
  failTurnAdmissionWithError,
  finishSession,
} from "./logical-session-lifecycle.js";

export const PRESERVED_SPAWN_ERROR_CODES: ReadonlySet<string> = new Set<string>([
  "acp_init_timeout",
  "acp_session_new_timeout",
  "acp_rpc_timeout",
  "acp_pre_ready_exit",
  "acp_no_session_id",
  "not_installed",
  "enoent",
  "eacces",
  "claude_root_not_allowed",
  "unsafe_windows_shell_args",
  "transient_start_failure",
  "agent_cli_missing",
]);

function resolveSpawnFailureCode(error: unknown, spawnDetails?: { errno?: unknown }): string {
  if (error instanceof TransientStartFailureError) return "transient_start_failure";
  const rawCode = error && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
  if (typeof rawCode === "string") {
    const normalized = rawCode.trim().toLowerCase();
    if (PRESERVED_SPAWN_ERROR_CODES.has(normalized)) return normalized;
  }
  if (typeof spawnDetails?.errno === "string") {
    const normalizedErrno = spawnDetails.errno.trim().toLowerCase();
    if (PRESERVED_SPAWN_ERROR_CODES.has(normalizedErrno)) return normalizedErrno;
  }
  return "failed_to_start";
}

export function queueCommand<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  message: AgentMessage,
  reason: QueuedCommand["reason"],
  nextState?: SessionState,
): DeliveryReceipt {
  ctx.queued.push({ message, reason, queuedAt: metricNow(ctx.host) });
  if (nextState) ctx.state = nextState;
  emitSessionEvent(ctx, { type: "command_queued", commandId: message.id, reason });
  return { status: "queued", reason, commandId: message.id };
}

export function enqueueSessionLaneAdmission<Specs, Id extends BackendId<Specs>, T>(
  ctx: LogicalSessionContext<Specs, Id>,
  operation: () => Promise<T>,
): Promise<T> {
  // Reserve the lane-wide FIFO slot synchronously. Preserve the historical
  // immediate first admission while every later root/steer waits on its tail.
  const startsImmediately = ctx.laneAdmissionPending === 0;
  ctx.laneAdmissionPending += 1;
  let reserved: Promise<T>;
  if (startsImmediately) {
    try {
      reserved = operation();
    } catch (error) {
      reserved = Promise.reject(error);
    }
  } else {
    reserved = ctx.laneAdmissionTail.then(operation);
  }
  const tail = reserved.then(() => {}, () => {});
  ctx.laneAdmissionTail = tail;
  void tail.then(() => {
    ctx.laneAdmissionPending = Math.max(0, ctx.laneAdmissionPending - 1);
  });
  return reserved;
}

export function admitCommand<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  method: "start" | "send",
  message: AgentMessage,
): Promise<DeliveryReceipt> {
  const attemptId = message.attemptId ?? message.id;
  const key = JSON.stringify([message.id, attemptId]);
  const canonical = JSON.stringify([message.id, attemptId, message.kind, message.text, message.sequence ?? null, message.delivery ?? "auto"]);
  const existing = ctx.commands.get(key);
  if (existing) {
    if (existing.method === method && existing.canonical === canonical) return existing.promise;
    return Promise.resolve({ status: "rejected", reason: "duplicate_conflict" });
  }
  const previous = ctx.latestCommands.get(message.id);
  if (previous) {
    const canRetryUnadmitted = !previous.admitted && previous.retryableFailure;
    const samePayload = JSON.stringify([previous.message.kind, previous.message.text, previous.message.sequence])
      === JSON.stringify([message.kind, message.text, message.sequence]);
    if (!canRetryUnadmitted && (!previous.returned || !samePayload)) {
      return Promise.resolve({ status: "rejected", reason: "duplicate_conflict" });
    }
  }
  let resolve!: (receipt: DeliveryReceipt) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<DeliveryReceipt>((yes, no) => { resolve = yes; reject = no; });
  const record: CommandRecord = {
    method,
    canonical,
    promise,
    message: { ...message },
    attemptId,
    ordinal: previous?.ordinal ?? ++ctx.commandOrdinal,
    admitted: false,
    returned: false,
    retryableFailure: false,
    observations: new Set(),
  };
  ctx.commands.set(key, record);
  ctx.latestCommands.set(message.id, record);
  ctx.commandAdmittedAt.set(message.id, metricNow(ctx.host));
  void admitFreshCommand(ctx, method, message).then((receipt) => {
    if (receipt.status === "rejected" || receipt.status === "skipped") ctx.commandAdmittedAt.delete(message.id);
    resolve(receipt);
  }, reject);
  return promise;
}

async function admitFreshCommand<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  method: "start" | "send",
  message: AgentMessage,
): Promise<DeliveryReceipt> {
  if (!message.id || !message.text) return { status: "rejected", reason: "invalid_input" };
  if (ctx.state === "closed" || ctx.state === "stopping" || ctx.finishing) {
    return { status: "rejected", reason: "closed" };
  }
  if (method === "start") {
    if (ctx.startedAdmitted) return { status: "rejected", reason: "already_started" };
    ctx.startedAdmitted = true;
    if (
      ctx.adapter.execution.lifetime === "turn"
      && ctx.adapter.execution.wakeStart === "deferred"
      && message.kind === "system"
    ) {
      return queueCommand(ctx, message, "waiting_for_message", "awaiting_first_message");
    }
    return startSessionTurn(ctx, [message], "prompt");
  }
  if (!ctx.startedAdmitted) return { status: "rejected", reason: "not_started" };
  if (message.delivery === "steer_only") {
    if (ctx.state !== "working" || !ctx.activeTurn || !ctx.lane) {
      return { status: "rejected", reason: "not_running" };
    }
    if (ctx.behavior.midTurnDelivery === "steer") {
      return deliverSteer(ctx, message, ctx.activeTurn);
    }
    if (ctx.behavior.midTurnDelivery === "safe_boundary_queue") {
      if (ctx.toolBoundaryFlushDisabled) {
        return { status: "rejected", reason: "not_running" };
      }
      const receipt = queueCommand(ctx, message, "unsafe_boundary");
      void flushSafeBoundaryQueue(ctx);
      return receipt;
    }
    return { status: "rejected", reason: "unsupported" };
  }
  if (ctx.state === "awaiting_first_message") {
    if (message.kind === "system") return queueCommand(ctx, message, "waiting_for_message");
    const prefix = ctx.queued.splice(0).map((item) => {
      recordQueueDwell(ctx, item);
      return item.message;
    });
    return startSessionTurn(ctx, [...prefix, message], "prompt");
  }
  if (ctx.state === "working" || ctx.state === "starting") {
    if (message.delivery === "next_turn") return queueCommand(ctx, message, "runtime_busy");
    if (ctx.behavior.midTurnDelivery === "steer" && ctx.activeTurn && ctx.lane) {
      return deliverSteer(ctx, message, ctx.activeTurn);
    }
    const reason = ctx.behavior.midTurnDelivery === "safe_boundary_queue"
      ? "unsafe_boundary"
      : "runtime_busy";
    const receipt = queueCommand(ctx, message, reason);
    if (ctx.behavior.midTurnDelivery === "safe_boundary_queue") {
      void flushSafeBoundaryQueue(ctx);
    }
    return receipt;
  }
  if (
    ctx.state === "idle"
    && (
      ctx.preparingTurn
      || ctx.queued.length > 0
      || ctx.safeBoundaryFlush !== undefined
      || ctx.safeBoundaryDelivery !== undefined
      || ctx.settingsUpdatePending
      || ctx.processTurnEnded
      || ctx.retiringLane !== null
    )
  ) {
    return queueCommand(ctx, message, "runtime_busy");
  }
  return startSessionTurn(ctx, [message], "prompt");
}

async function startSessionTurn<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
  rawMessages: AgentMessage[],
  delivery: "prompt" | "steer",
): Promise<DeliveryReceipt> {
  let messages = rawMessages;
  if (ctx.host.prepareDeliveryBatch) {
    ctx.preparingTurn = true;
    try {
      messages = await prepareBatchForDelivery(ctx, rawMessages, delivery);
    } finally {
      ctx.preparingTurn = false;
    }
    if (ctx.state === "closed" || ctx.state === "stopping" || ctx.finishing) {
      return { status: "rejected", reason: "closed" };
    }
    if (messages.length === 0) {
      for (const dropped of rawMessages) ctx.commandAdmittedAt.delete(dropped.id);
      void startNextQueuedTurn(ctx);
      return { status: "skipped", commandId: rawMessages.at(-1)!.id };
    }
    const keptIds = new Set(messages.map((message) => message.id));
    for (const dropped of rawMessages) {
      if (!keptIds.has(dropped.id)) ctx.commandAdmittedAt.delete(dropped.id);
    }
  }
  const turnId = ctx.host.createId();
  const commandIds = messages.map((message) => message.id);
  const terminalOwner = ctx.adapter.beginTurn?.();
  ctx.activeTurn = {
    turnId,
    commandIds: [...commandIds],
    ...(terminalOwner ? { terminalOwner } : {}),
    pendingMessage: emptySemanticAssembler(),
    pendingReasoning: emptySemanticAssembler(),
    lastWorkHeartbeatAt: null,
  };
  ctx.turnError = undefined;
  ctx.interruptedTurnId = undefined;
  ctx.processTurnEnded = false;
  ctx.toolBoundaryOpen = true;
  ctx.toolBoundaryFlushDisabled = false;
  ctx.state = "starting";
  const generation = ctx.lifecycleGeneration;
  const text = messages.map((message) => message.text).join(QUEUED_BATCH_SEPARATOR);
  const admission: TurnAdmission = {
    messages,
    turnId,
    delivery,
    finalized: false,
    accepted: false,
    pendingEvents: [],
  };
  ctx.turnAdmission = admission;
  const current = messages.at(-1)!;
  const acceptedReceipt: DeliveryReceipt = {
    status: "accepted",
    delivery,
    commandId: current.id,
    turnId,
  };
  const admit = async (reuseExistingLane: boolean): Promise<DeliveryReceipt> => {
    try {
      let laneAdmission: LaneAdmission;
      if (reuseExistingLane) {
        laneAdmission = await ctx.ops.sendLane(text, "idle", messages);
      } else {
        const opened = await openPhysicalLane(ctx, text, generation);
        if (!opened) {
          // A racing stop owns terminal settlement. Preserve the historical
          // contract that session_closed is observable before start resolves.
          if (ctx.finishPromise) await ctx.finishPromise;
          return { status: "rejected", reason: "closed" };
        }
        laneAdmission = opened;
      }
      if (!isStartCurrent(ctx, generation, turnId)) {
        return { status: "rejected", reason: "closed" };
      }
      ctx.ops.acceptTurnAdmission(admission, laneAdmission);
      void flushSafeBoundaryQueue(ctx);
      return acceptedReceipt;
    } catch (error) {
      if (!isStartCurrent(ctx, generation, turnId) || admission.finalized) {
        return admission.accepted ? acceptedReceipt : { status: "rejected", reason: "closed" };
      }
      const spawnDetails = error instanceof SpawnStartFailureError
        ? error.details
        : (() => {
            const direct = getSpawnFailureDetails(error);
            return direct ? toSpawnFailureJsonDetails(direct) : undefined;
          })();
      const spawnRetryable = error instanceof SpawnStartFailureError
        ? error.retryable
        : !isDefinitiveSpawnErrno(typeof spawnDetails?.errno === "string" ? spawnDetails.errno : undefined);
      const failure = error instanceof StructuredLaneAdmissionError
        ? driverError(
          error.code === "authentication_required" ? "authentication" : "configuration",
          error.code,
          error.message,
          false,
        )
        : driverError(
          "process",
          resolveSpawnFailureCode(error, spawnDetails),
          error instanceof TransientStartFailureError || error instanceof SpawnStartFailureError
            ? error.message
            : (() => {
                const direct = getSpawnFailureDetails(error);
                return direct ? formatSpawnFailureMessage(direct) : String(error);
              })(),
          spawnRetryable,
          spawnDetails,
        );
      if (ctx.launch.resumeSessionId && ctx.resumeOutcome === "pending") {
        ctx.resumeOutcome = error instanceof StructuredLaneAdmissionError && error.code === "reset_required"
          ? "reset_required"
          : "failed";
      }
      failTurnAdmissionWithError(ctx, failure);
      ctx.activeTurn = undefined;
      const failedLane = ctx.lane;
      if (failedLane) {
        ctx.lane = null;
        await settleLaneStop(ctx, failedLane, "failed_start", 0);
      }
      emitSessionEvent(ctx, { type: "session_failed", error: failure });
      await finishSession(
        ctx,
        (cleanup) => ({ outcome: "failed_to_start", requested: false, error: failure, cleanup }),
        "failed_start",
      );
      return { status: "rejected", reason: "runtime_unavailable", error: failure };
    }
  };
  const reuseExistingLane = ctx.adapter.execution.lifetime === "session" && ctx.lane !== null;
  return ctx.ops.enqueueLaneAdmission(() => admit(reuseExistingLane));
}

export async function startNextQueuedTurn<Specs, Id extends BackendId<Specs>>(
  ctx: LogicalSessionContext<Specs, Id>,
): Promise<void> {
  if (
    ctx.state !== "idle"
    || ctx.preparingTurn
    || ctx.queued.length === 0
    || ctx.safeBoundaryFlush !== undefined
    || ctx.safeBoundaryDelivery !== undefined
    || ctx.settingsUpdatePending
    || ctx.processTurnEnded
    || ctx.retiringLane
  ) return;
  while (ctx.queued.length > 0) {
    const items = takeBatch(ctx.queued, (entry) => entry.message)
      .filter((entry) => {
        if (entry.message.delivery !== "steer_only") return true;
        ctx.commandAdmittedAt.delete(entry.message.id);
        return false;
      });
    if (items.length === 0) continue;
    for (const item of items) recordQueueDwell(ctx, item);
    await startSessionTurn(ctx, items.map((item) => item.message), "prompt");
    return;
  }
}
