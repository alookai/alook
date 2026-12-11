import type { AgentMessage } from "@alook/agent-driver";
import type { AgentMsg } from "./manager-policy.js";
import type { FailedCommandOpts, ManagerRuntimeHost } from "./manager-context.js";
import {
  SESSION_STOP_GRACE_MS,
  isTurnBoundarySteeringCancellation,
  type ActiveSpawnState,
  type ActiveTurnSpan,
  type DaemonAgentSession,
  type PendingDeliveryTrace,
  type PreparedUnreadDelivery,
} from "./manager-trace-types.js";
import { nowLocalISO } from "../util/local-time.js";
import type { TypingChannelScope } from "./typing-scope-tracker.js";

export function withFooter(host: ManagerRuntimeHost, text: string, includeWakeFooter = false): string {
  return includeWakeFooter && host.opts.wakePromptFooter
    ? `${text}\n\n${host.opts.wakePromptFooter}`
    : text;
}

function stampNow(host: ManagerRuntimeHost, text: string): string {
  return host.opts.stampWakePromptTime ? `[${nowLocalISO()}] ${text}` : text;
}

export function prepareDelivery(
  host: ManagerRuntimeHost,
  message: AgentMsg,
): AgentMsg & { preparedInput: NonNullable<AgentMsg["preparedInput"]> } {
  return {
    ...message,
    preparedInput: message.preparedInput ?? {
      id: message.id!,
      kind: "user",
      text: stampNow(host, host.withFooter(message.text, message.includeWakeFooter)),
      sequence: message.seq,
    },
  };
}

export function canSend(host: ManagerRuntimeHost, agentId: string): boolean {
  const session = host.sessions.get(agentId);
  const owner = host.activeSpawnState.get(agentId);
  const agent = host.state.agents[agentId];
  if (!session || !owner || owner.session !== session || owner.torndown || owner.superseded
    || agent?.status !== "running" || agent.resetting
    || agent.execution.sessionInstanceId !== session.sessionInstanceId) return false;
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
  if (message.typingChannels && message.typingChannels.length > 0) {
    owner.pendingTypingChannels.set(commandId, message.typingChannels);
  }
  owner.pendingDeliverySpans.set(commandId, {
    sessionInstanceId,
    span,
    mode,
    driverObserved: false,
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

export function settlePendingDelivery(
  host: ManagerRuntimeHost,
  owner: ActiveSpawnState,
  commandId: string,
  outcome: "accepted" | "failed" | "rejected" | "skipped" = "failed",
): PendingDeliveryTrace | undefined {
  const pending = owner.pendingDeliverySpans.get(commandId);
  if (!pending) return undefined;
  owner.pendingDeliverySpans.delete(commandId);
  host.dispatch({
    type: "admission_settled",
    agentId: owner.agentId,
    sessionInstanceId: pending.sessionInstanceId,
    commandId,
    outcome,
    ...(outcome === "skipped" || outcome === "rejected" ? { nowMs: host.now() } : {}),
  }, owner);
  if (
    (outcome === "skipped" || outcome === "rejected" || outcome === "failed")
    && host.pendingRuntimeConfigUpdates.has(owner.agentId)
  ) {
    queueMicrotask(() => {
      if (
        host.shuttingDown
        || owner.torndown
        || owner.superseded
        || owner.terminationSemantics === "owner_request"
        || !host.pendingRuntimeConfigUpdates.has(owner.agentId)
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
  owner.pendingTypingChannels.delete(commandId);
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
  for (const commandId of state.pendingDeliverySpans.keys()) {
    const launchId = state.unreadHooks.get(commandId)?.launchId
      ?? state.pendingUnreadMessages.get(commandId)?.unreadLaunchId;
    if (!launchId || seen.has(launchId)) continue;
    seen.add(launchId);
    host.notifyUnreadDropped(agentId, launchId);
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
  host.clearCommandHooks(owner, commandId);
  if (unreadHook?.onRejected) return (retryable) => { try { unreadHook.onRejected!(retryable); } catch {} };
  if (unreadHook || pendingUnread) {
    const launchId = unreadHook?.launchId ?? pendingUnread?.unreadLaunchId;
    return (retryable) => host.notifyUnreadDropped(agentId, launchId, retryable);
  }
  return null;
}

export async function runUnreadPreparation(
  host: ManagerRuntimeHost,
  agentId: string,
  message: AgentMsg,
  fallbackTypingChannels?: readonly TypingChannelScope[],
): Promise<PreparedUnreadDelivery> {
  try {
    return await host.opts.prepareUnreadDelivery!(agentId, message, fallbackTypingChannels);
  } catch {
    return { kind: "deliver", text: message.text, includeWakeFooter: true };
  }
}

export function skipPendingDelivery(
  host: ManagerRuntimeHost,
  owner: ActiveSpawnState,
  commandId: string,
): void {
  host.clearCommandHooks(owner, commandId);
  if (owner.pendingDeliverySpans.has(commandId)) {
    host.settlePendingDelivery(owner, commandId, "skipped");
    owner.inputDeliveries.delete(commandId);
  }
}

export function registerPreparedUnreadHooks(
  owner: ActiveSpawnState,
  commandId: string,
  launchId: string | undefined,
  prepared: Extract<PreparedUnreadDelivery, { kind: "deliver" }>,
  fallbackTypingChannels?: readonly TypingChannelScope[],
): void {
  owner.unreadHooks.set(commandId, {
    launchId,
    onReturned: prepared.onReturned,
    onRejected: prepared.onRejected,
  });
  const resolvedTypingChannels = prepared.typingChannels ?? fallbackTypingChannels;
  owner.pendingTypingChannels.delete(commandId);
  if (prepared.onAccepted || prepared.inlinedMessages?.length || resolvedTypingChannels?.length) {
    owner.acceptedCallbacks.set(commandId, {
      onAccepted: prepared.onAccepted,
      inlinedMessages: prepared.inlinedMessages,
      ...(resolvedTypingChannels?.length ? { typingChannels: resolvedTypingChannels } : {}),
    });
  } else {
    owner.acceptedCallbacks.delete(commandId);
  }
}

export function handleFailedCommand(host: ManagerRuntimeHost, opts: FailedCommandOpts): void {
  const { agentId, owner, commandId, inputFailure, code, detail } = opts;
  if (opts.requirePending && !owner.pendingDeliverySpans.has(commandId)) return;
  const rejectUnread = host.takeUnreadRejecter(agentId, owner, commandId);
  const turnBoundarySteeringCancelled = inputFailure && isTurnBoundarySteeringCancellation(code);
  const isCloseCode = code === "session_stopping" || code === "session_stopped" || code === "session_closed" || code === "closed";
  const ownerOrCleanClose = host.shuttingDown
    || owner.superseded
    || owner.terminationSemantics === "owner_request"
    || owner.terminationSemantics === "idle_stop";
  const nonOwnerAbortClose = isCloseCode && !ownerOrCleanClose;
  const cleanStopCancel = isCloseCode && ownerOrCleanClose;
  if (!rejectUnread && turnBoundarySteeringCancelled) owner.retriedCommandIds.add(commandId);
  const requeueInputOnClose = nonOwnerAbortClose
    || (cleanStopCancel && !host.shuttingDown && host.state.agents[agentId]?.resetting === true);
  const pending = host.settlePendingDelivery(
    owner,
    commandId,
    rejectUnread
      ? "skipped"
      : inputFailure && !turnBoundarySteeringCancelled && !requeueInputOnClose
        ? "rejected"
        : "failed",
  );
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
  if (!nonOwnerAbortClose && !willAbortAndStop) {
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
      const dropLaunchId = !owner.hasEstablished && owner.initialUnreadLaunchId ? owner.initialUnreadLaunchId : undefined;
      host.opts.onSessionBoundaryReset?.(agentId, {
        preservePending: true,
        ...(dropLaunchId ? { dropLaunchId } : {}),
      });
      opts.stopSession();
    }
  }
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
  try {
    sent = session.send(input);
    host.markPendingDeliveryObserved(owner, input.id);
    host.log.info("steering message submitted to logical session", { agentId, mode });
  } catch (error) {
    rejectDelivery("send_failed", String(error));
    if (rethrowIdleSyncError && !hasExistingRoot) throw error;
    return;
  }
  void Promise.resolve(sent).then((receipt) => {
    if (owner.torndown || host.sessions.get(agentId) !== session || host.activeSpawnState.get(agentId) !== owner) return;
    if (receipt.status === "rejected" && owner.pendingDeliverySpans.has(input.id)) {
      rejectDelivery(
        receipt.error?.code ?? receipt.reason,
        receipt.error?.message ?? `Delivery rejected (${receipt.reason})`,
        receipt.error?.retryable === true,
      );
    }
  }).catch((error) => {
    if (owner.torndown || host.sessions.get(agentId) !== session || host.activeSpawnState.get(agentId) !== owner) return;
    if (owner.pendingDeliverySpans.has(input.id)) rejectDelivery("send_failed", String(error));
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
  const pendingTyping = owner.pendingTypingChannels.get(commandId);
  if (pendingTyping) owner.pendingTypingChannels.delete(commandId);
  const typingChannels = accepted?.typingChannels ?? pendingTyping;
  if (typingChannels && typingChannels.length > 0) {
    try {
      host.opts.onTypingChannelsActivated?.({ agentId, channels: typingChannels });
    } catch {
      // Post-acceptance hook must never disrupt runtime event processing.
    }
  }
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
