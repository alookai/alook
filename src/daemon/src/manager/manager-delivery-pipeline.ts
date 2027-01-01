import type { AgentMessage, BuiltinBackendId } from "@alook/agent-driver";
import {
  AGENT_CLI_MISSING_CODE, AGENT_CLI_MISSING_MESSAGE, refreshWorkspaceCliLink, resolveAlookCliPathWithFallback,
} from "../discovery.js";
import { clampBotOpDurationMs, emitBotSteer, emitOpError } from "../telemetry/op-telemetry-buffer.js";
import type { AgentMsg } from "./manager-policy.js";
import type { FailedCommandOpts, ManagerRuntimeHost } from "./manager-context.js";
import { hasPendingBoundaryUpdate } from "./manager-runtime-config.js";
import { emitWorkloadRuntimeError, isCloneWorkload, notifyMainSessionBoundary } from "./manager-trace-recorder.js";
import {
  SESSION_STOP_GRACE_MS,
  isTurnBoundarySteeringCancellation,
  type ActiveSpawnState,
  type ActiveTurnSpan,
  type DaemonAgentSession,
  type PendingDeliveryTrace,
  type PreparedUnreadDelivery,
  type UnreadDeliveryContext,
} from "./manager-trace-types.js";
import { nowLocalISO } from "../util/local-time.js";

export function withFooter(host: ManagerRuntimeHost, text: string, includeWakeFooter = false): string {
  return includeWakeFooter && host.opts.wakePromptFooter
    ? `${text}\n\n${host.opts.wakePromptFooter}`
    : text;
}

function stampNow(host: ManagerRuntimeHost, text: string, agentId?: string): string {
  const shouldStamp = agentId !== undefined && isCloneWorkload(host, agentId)
    ? false
    : host.opts.stampWakePromptTime;
  return shouldStamp ? `[${nowLocalISO()}] ${text}` : text;
}

export function prepareDelivery(
  host: ManagerRuntimeHost,
  message: AgentMsg,
  agentId?: string,
): AgentMsg & { preparedInput: NonNullable<AgentMsg["preparedInput"]> } {
  return {
    ...message,
    preparedInput: message.preparedInput ?? {
      id: message.id!,
      kind: "user",
      text: stampNow(host, withFooter(host, message.text, message.includeWakeFooter), agentId),
      sequence: message.seq,
      ...(message.delivery ? { delivery: message.delivery } : {}),
    },
  };
}

export function abortUnreadForAccountRollover(
  host: ManagerRuntimeHost,
  agentId: string,
  session: DaemonAgentSession,
  unreadLaunchId?: string,
  prepared?: PreparedUnreadDelivery,
  requeueMessages?: readonly AgentMsg[],
): void {
  if (requeueMessages && requeueMessages.length > 0) {
    host.dispatch({ type: "queue_delivery", agentId, messages: [...requeueMessages] });
  }
  if (prepared?.kind === "skip") {
    try { prepared.onSkipped?.(); } catch {}
  } else {
    if (prepared?.kind === "deliver") {
      try { prepared.onReturned?.(true); } catch {}
    }
    host.notifyUnreadDropped(agentId, unreadLaunchId, true);
  }
  void host.restartForRuntimeConfig(agentId, session, { forgetSession: true });
}

export function canSend(host: ManagerRuntimeHost, agentId: string): boolean {
  const session = host.sessions.get(agentId);
  const owner = host.activeSpawnState.get(agentId);
  const agent = host.state.agents[agentId];
  if (
    !session || !owner || owner.session !== session || owner.torndown || owner.superseded
    || agent?.status !== "running" || agent.resetting
    || hasPendingBoundaryUpdate(host, agentId)
    || agent.execution.sessionInstanceId !== session.sessionInstanceId
  ) return false;
  const driverState = session.snapshot().state;
  return driverState !== "stopping" && driverState !== "closed";
}

export function beginPendingDelivery(
  host: ManagerRuntimeHost,
  owner: ActiveSpawnState,
  commandId: string,
  message: AgentMsg,
  mode: "busy" | "idle",
  span: ActiveTurnSpan | null,
  requeueOnFailure = true,
): boolean {
  const sessionInstanceId = owner.sessionInstanceId;
  if (!sessionInstanceId || owner.pendingDeliverySpans.has(commandId)) return false;
  owner.inputDeliveries.set(commandId, message);
  owner.pendingDeliverySpans.set(commandId, {
    sessionInstanceId,
    span,
    mode,
    driverObserved: false,
    submittedAtMs: host.now(),
  });
  host.dispatch({
    type: "admission_started",
    agentId: owner.agentId,
    sessionInstanceId,
    commandId,
    exactAgentMsg: message,
    mode,
    requeueOnFailure,
    nowMs: host.now(),
  }, owner);
  return true;
}

export function markPendingDeliveryObserved(owner: ActiveSpawnState, commandId: string): void {
  const pending = owner.pendingDeliverySpans.get(commandId);
  if (pending) pending.driverObserved = true;
}

export function acknowledgePendingDelivery(
  host: ManagerRuntimeHost,
  owner: ActiveSpawnState,
  commandId: string,
): void {
  const pending = owner.pendingDeliverySpans.get(commandId);
  if (!pending) return;
  host.dispatch({
    type: "admission_acknowledged",
    agentId: owner.agentId,
    sessionInstanceId: pending.sessionInstanceId,
    commandId,
  }, owner);
}

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, max = 64): void {
  if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function settlePendingDelivery(
  host: ManagerRuntimeHost,
  owner: ActiveSpawnState,
  commandId: string,
  outcome: "accepted" | "failed" | "rejected" | "skipped" = "failed",
  allowIdlePublish = false,
): PendingDeliveryTrace | undefined {
  const pending = owner.pendingDeliverySpans.get(commandId);
  if (!pending) return undefined;
  owner.pendingDeliverySpans.delete(commandId);
  if (outcome === "accepted") {
    const submittedAt = pending.submittedAtMs ?? host.now();
    if (pending.mode === "idle") {
      setBoundedMapEntry(owner.acceptedIdleDeliveries, commandId, submittedAt);
    } else if (!pending.steerTelemetryEmitted) {
      pending.steerTelemetryEmitted = true;
      setBoundedMapEntry(owner.acceptedBusySteers, commandId, submittedAt);
      const surface = isCloneWorkload(host, owner.agentId) ? "local_clone" : "bot_wake";
      emitBotSteer(host.opts.onOpTelemetry, surface, "ok", clampBotOpDurationMs(submittedAt, host.now()));
    }
  }
  host.dispatch({
    type: "admission_settled",
    agentId: owner.agentId,
    sessionInstanceId: pending.sessionInstanceId,
    commandId,
    outcome,
    ...(allowIdlePublish ? { allowIdlePublish: true } : {}),
    ...(outcome !== "accepted" ? { nowMs: host.now() } : {}),
  }, owner);
  if (
    (outcome === "skipped" || outcome === "rejected" || outcome === "failed")
    && hasPendingBoundaryUpdate(host, owner.agentId)
  ) {
    queueMicrotask(() => {
      if (
        host.shuttingDown
        || owner.torndown
        || owner.superseded
        || owner.terminationSemantics === "owner_request"
        || owner.terminationSemantics === "lifecycle_reset"
        || !hasPendingBoundaryUpdate(host, owner.agentId)
        || host.sessions.get(owner.agentId) !== owner.session
        || !host.canConvergeRuntimeConfigNow(host.state.agents[owner.agentId])
      ) {
        return;
      }
      void host.convergeRuntimeConfig(owner.agentId);
    });
  }
  return pending;
}

export function clearCommandHooks(owner: ActiveSpawnState, commandId: string): void {
  owner.pendingUnreadMessages.delete(commandId);
  owner.unreadHooks.delete(commandId);
  owner.acceptedCallbacks.delete(commandId);
  owner.pendingTimelineInboxPulls.delete(commandId);
}

export function notifyUnreadDropped(
  host: ManagerRuntimeHost,
  agentId: string,
  launchId?: string,
  retryable = false,
): void {
  try { host.opts.onUnreadDropped?.(agentId, launchId, retryable); } catch {}
}

export function dropPendingUnreadForState(
  host: ManagerRuntimeHost,
  agentId: string,
  state: ActiveSpawnState,
): void {
  const seen = new Set<string>();
  for (const commandId of [...state.pendingDeliverySpans.keys()]) {
    const hook = state.unreadHooks.get(commandId);
    const launchId = hook?.launchId
      ?? state.pendingUnreadMessages.get(commandId)?.unreadLaunchId;
    if (launchId) {
      if (seen.has(launchId)) continue;
      seen.add(launchId);
      notifyUnreadDropped(host, agentId, launchId);
    } else if (hook?.onRejected || hook?.onReturned) {
      state.unreadHooks.delete(commandId);
      try {
        (hook.onRejected ?? hook.onReturned)!(false);
      } catch {}
    }
  }
}

export function takeUnreadRejecter(
  host: ManagerRuntimeHost,
  agentId: string,
  owner: ActiveSpawnState,
  commandId: string,
): ((retryable: boolean) => void) | null {
  const unreadHook = owner.unreadHooks.get(commandId);
  const pendingUnread = owner.pendingUnreadMessages.get(commandId);
  clearCommandHooks(owner, commandId);
  if (unreadHook?.onRejected) return (retryable) => { try { unreadHook.onRejected!(retryable); } catch {} };
  if (unreadHook || pendingUnread) {
    const launchId = unreadHook?.launchId ?? pendingUnread?.unreadLaunchId;
    return (retryable) => notifyUnreadDropped(host, agentId, launchId, retryable);
  }
  return null;
}

export async function runUnreadPreparation(
  host: ManagerRuntimeHost,
  agentId: string,
  message: AgentMsg,
  context?: UnreadDeliveryContext,
): Promise<PreparedUnreadDelivery> {
  const workloadPrep = host.workloads.get(agentId)?.prepareUnreadDelivery;
  try {
    return workloadPrep
      ? await workloadPrep(message, context)
      : await host.opts.prepareUnreadDelivery!(agentId, message, context);
  } catch {
    return { kind: "deliver", text: message.text, includeWakeFooter: true };
  }
}

export function skipPendingDelivery(
  host: ManagerRuntimeHost,
  owner: ActiveSpawnState,
  commandId: string,
): void {
  clearCommandHooks(owner, commandId);
  if (owner.pendingDeliverySpans.has(commandId)) {
    settlePendingDelivery(host, owner, commandId, "skipped");
    owner.inputDeliveries.delete(commandId);
  }
}

export function registerPreparedUnreadHooks(
  owner: ActiveSpawnState,
  commandId: string,
  launchId: string | undefined,
  prepared: Extract<PreparedUnreadDelivery, { kind: "deliver" }>,
): void {
  owner.unreadHooks.set(commandId, {
    launchId,
    onReturned: prepared.onReturned,
    onRejected: prepared.onRejected,
  });
  if (prepared.onAccepted || prepared.inlinedMessages?.length) {
    owner.acceptedCallbacks.set(commandId, {
      onAccepted: prepared.onAccepted,
      inlinedMessages: prepared.inlinedMessages,
    });
  } else {
    owner.acceptedCallbacks.delete(commandId);
  }
}

export function handleFailedCommand(host: ManagerRuntimeHost, opts: FailedCommandOpts): void {
  const { agentId, owner, commandId, inputFailure, code, detail } = opts;
  if (opts.requirePending && !owner.pendingDeliverySpans.has(commandId)) return;
  const hasCustomRejecter = Boolean(owner.unreadHooks.get(commandId)?.onRejected);
  const rejectUnread = takeUnreadRejecter(host, agentId, owner, commandId);
  const turnBoundarySteeringCancelled = inputFailure && isTurnBoundarySteeringCancellation(code);
  const isCloseCode = code === "session_stopping" || code === "session_stopped" || code === "session_closed" || code === "closed";
  const ownerOrCleanClose = host.shuttingDown
    || owner.superseded
    || owner.terminationSemantics === "owner_request"
    || owner.terminationSemantics === "lifecycle_reset"
    || owner.terminationSemantics === "idle_stop";
  const nonOwnerAbortClose = isCloseCode && !ownerOrCleanClose;
  const cleanStopCancel = isCloseCode && ownerOrCleanClose;
  if (!rejectUnread && turnBoundarySteeringCancelled) owner.retriedCommandIds.add(commandId);
  const requeueInputOnClose = nonOwnerAbortClose
    || (cleanStopCancel && !host.shuttingDown && host.state.agents[agentId]?.resetting === true);
  const pending = settlePendingDelivery(
    host,
    owner,
    commandId,
    rejectUnread
      ? "skipped"
      : inputFailure && !turnBoundarySteeringCancelled && !requeueInputOnClose
        ? "rejected"
        : "failed",
  );
  if (
    pending?.mode === "busy"
    && !pending.steerTelemetryEmitted
    && (pending.driverObserved || code === "send_failed")
  ) {
    pending.steerTelemetryEmitted = true;
    const steerOutcome = turnBoundarySteeringCancelled || nonOwnerAbortClose || cleanStopCancel
      ? "cancelled"
      : "error";
    const errorCode = turnBoundarySteeringCancelled ? "turn_boundary_cancelled" : code;
    const surface = isCloneWorkload(host, agentId) ? "local_clone" : "bot_wake";
    emitBotSteer(
      host.opts.onOpTelemetry,
      surface,
      steerOutcome,
      clampBotOpDurationMs(pending.submittedAtMs, host.now()),
      errorCode,
      "send_failed",
    );
  }
  owner.inputDeliveries.delete(commandId);
  // On non-owner session aborts or abort+stopSession paths, keep `inFlightLaunchId` intact
  // until `onSessionBoundaryReset` runs so the wake is atomically preserved (established) or
  // dropped without wiping concurrent dirty wakes (unestablished).
  const willAbortAndStop = !turnBoundarySteeringCancelled
    && !nonOwnerAbortClose
    && !cleanStopCancel
    && !inputFailure
    && (!opts.shouldAbortRoot || opts.shouldAbortRoot(pending))
    && Boolean(opts.stopSession);
  if ((!nonOwnerAbortClose && !willAbortAndStop) || hasCustomRejecter) {
    rejectUnread?.(turnBoundarySteeringCancelled || (inputFailure && opts.retryable === true));
  }
  if (turnBoundarySteeringCancelled) {
    if (!rejectUnread && pending) {
      host.log.info("steering delivery cancelled at turn boundary; requeued for next turn", { agentId, commandId, code });
    }
    return;
  }
  if (nonOwnerAbortClose || cleanStopCancel) return;
  if (inputFailure) {
    host.emitErrorAudit(agentId, "runtime", code, detail);
    return;
  }
  if (!opts.shouldAbortRoot || opts.shouldAbortRoot(pending)) {
    host.closeTurn(owner, opts.abortSpan ? opts.abortSpan(pending) : (pending?.span ?? null), { event: "turn_abort", abortCause: "send_threw" });
    host.emitErrorAudit(agentId, "runtime", code, detail);
    if (opts.stopSession) {
      owner.commandFailed = true;
      const dropLaunchId = !owner.hasEstablished && owner.initialUnreadLaunchId ? owner.initialUnreadLaunchId : undefined;
      void notifyMainSessionBoundary(host, agentId, {
        boundary: { preservePending: true, ...(dropLaunchId ? { dropLaunchId } : {}) },
      });
      opts.stopSession();
    }
  }
}

export function guardWarmCliDelivery(
  host: ManagerRuntimeHost, owner: ActiveSpawnState, commandIds: readonly string[],
  backendId: BuiltinBackendId, hasExistingRoot: boolean, associatedSpan: ActiveTurnSpan | null,
): boolean {
  const current = owner.agentCliPath;
  if (!current) return true;
  const resolved = resolveAlookCliPathWithFallback(current);
  if (resolved === current) return true;
  if (resolved && (!owner.workingDirectory || refreshWorkspaceCliLink(owner.workingDirectory, resolved))) {
    owner.onAgentCliPathHealed?.(resolved);
    owner.agentCliPath = resolved;
    return true;
  }
  host.log.error("agent CLI entrypoint missing; aborting wake", { agentId: owner.agentId, missingPath: current });
  const abortSpan = associatedSpan ?? commandIds.map((id) => owner.pendingDeliverySpans.get(id)?.span).find(Boolean);
  if (!hasExistingRoot) host.closeTurn(owner, abortSpan ?? null, { event: "turn_abort", abortCause: "send_threw" });
  for (const commandId of commandIds) {
    const rejectUnread = takeUnreadRejecter(host, owner.agentId, owner, commandId);
    settlePendingDelivery(host, owner, commandId, rejectUnread ? "skipped" : "rejected");
    owner.inputDeliveries.delete(commandId);
    rejectUnread?.(false);
  }
  const err = { code: AGENT_CLI_MISSING_CODE, message: AGENT_CLI_MISSING_MESSAGE };
  const onOp = host.opts.onOpTelemetry;
  const isClone = isCloneWorkload(host, owner.agentId);
  if (hasExistingRoot) emitBotSteer(onOp, isClone ? "local_clone" : "bot_wake", "error", 0, err.code);
  else emitOpError(onOp, "daemon.agent_turn", backendId, isClone ? "clone_turn" : "bot_turn", err.code);
  host.emitErrorAudit(owner.agentId, "runtime", err.code, err.message);
  const info = { backendId, ...err, notifyTurnFailed: { beforeStart: false } };
  if (!owner.superseded) emitWorkloadRuntimeError(host, owner.agentId, owner, info);
  return false;
}

export function submitSessionSend(
  host: ManagerRuntimeHost,
  agentId: string,
  owner: ActiveSpawnState,
  session: DaemonAgentSession,
  mode: "busy" | "idle",
  input: AgentMessage,
  hasExistingRoot: boolean,
  associatedSpan: ActiveTurnSpan | null,
  rethrowIdleSyncError: boolean,
): void {
  if (!guardWarmCliDelivery(host, owner, [input.id], session.backend, hasExistingRoot, associatedSpan)) return;
  const rejectDelivery = (code: string, detail: string, retryable = false) =>
    host.handleFailedCommand({
      agentId,
      owner,
      commandId: input.id,
      inputFailure: hasExistingRoot,
      retryable,
      code,
      detail,
      requirePending: true,
      abortSpan: (pending) => pending?.span ?? associatedSpan,
      stopSession: () => { void session.stop({ reason: "shutdown", forceAfterMs: SESSION_STOP_GRACE_MS }); },
    });
  let sent: ReturnType<DaemonAgentSession["send"]>;
  const pendingBeforeSend = owner.pendingDeliverySpans.get(input.id);
  if (pendingBeforeSend) {
    pendingBeforeSend.mode = hasExistingRoot ? "busy" : "idle";
    pendingBeforeSend.submittedAtMs ??= host.now();
  }
  try {
    sent = session.send(input);
    markPendingDeliveryObserved(owner, input.id);
    host.log.info("steering message submitted to logical session", { agentId, mode });
  } catch (error) {
    rejectDelivery("send_failed", String(error));
    if (rethrowIdleSyncError && !hasExistingRoot) throw error;
    return;
  }
  void Promise.resolve(sent).then((receipt) => {
    if (owner.torndown || host.sessions.get(agentId) !== session || host.activeSpawnState.get(agentId) !== owner) return;
    if (receipt.status === "rejected" && owner.pendingDeliverySpans.has(input.id)) {
      if (receipt.error && !owner.superseded) {
        const resetsAt = typeof receipt.error.details?.resetsAt === "string"
          ? receipt.error.details.resetsAt : undefined;
        emitWorkloadRuntimeError(host, agentId, owner, {
          backendId: session.backend,
          code: receipt.error.code,
          message: receipt.error.message,
          resetsAt,
          notifyTurnFailed: { beforeStart: true },
        });
      }
      rejectDelivery(
        receipt.error?.code ?? receipt.reason,
        receipt.error?.message ?? `Delivery rejected (${receipt.reason})`,
        receipt.error?.retryable === true,
      );
    }
  }).catch((error) => {
    if (owner.torndown || host.sessions.get(agentId) !== session || host.activeSpawnState.get(agentId) !== owner) return;
    const code = (error as { code?: string } | undefined)?.code ?? "send_failed";
    const message = error instanceof Error ? error.message : String(error);
    const resetsAt = typeof (error as { resetsAt?: unknown } | undefined)?.resetsAt === "string"
      ? (error as { resetsAt: string }).resetsAt : undefined;
    if (!owner.superseded) {
      emitWorkloadRuntimeError(host, agentId, owner, {
        backendId: session.backend, code, message, resetsAt, notifyTurnFailed: { beforeStart: !hasExistingRoot },
      });
    }
    if (owner.pendingDeliverySpans.has(input.id)) rejectDelivery(code, message);
  });
}

export function enqueueDeliveryStep(host: ManagerRuntimeHost, agentId: string, step: () => Promise<void>): void {
  const previous = host.deliveryPreparationTails.get(agentId) ?? Promise.resolve();
  const next = previous.then(step, step);
  host.deliveryPreparationTails.set(agentId, next);
  void next.finally(() => {
    if (host.deliveryPreparationTails.get(agentId) === next) {
      host.deliveryPreparationTails.delete(agentId);
    }
  });
}

export function notifyCommandAccepted(
  host: ManagerRuntimeHost,
  agentId: string,
  owner: ActiveSpawnState,
  commandId: string,
): void {
  owner.pendingUnreadMessages.delete(commandId);
  const accepted = owner.acceptedCallbacks.get(commandId);
  if (accepted) owner.acceptedCallbacks.delete(commandId);
  if (!accepted) return;
  try {
    accepted.onAccepted?.();
  } catch {
    // Post-acceptance hook must never disrupt runtime event processing.
  }
  if (accepted.inlinedMessages && accepted.inlinedMessages.length > 0) {
    if (owner.timelineTurnOwner) {
      host.opts.timeline?.recordInboxPull?.(agentId, owner.timelineTurnOwner, accepted.inlinedMessages);
    } else {
      owner.pendingTimelineInboxPulls.set(commandId, accepted.inlinedMessages);
    }
  }
}
