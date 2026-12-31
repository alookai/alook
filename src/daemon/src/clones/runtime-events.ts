import type { BuiltinBackendId, SessionActivityObservation } from "@alook/agent-driver";
import { tokenUsageCapability, type TurnEndReason } from "@alook/shared";
import { ANALYTICS_PUBLIC_MAX_VALUE } from "@alook/shared/analytics";
import {
  clampBotOpDurationMs,
  emitBotSteer,
  emitBotTtft,
  type DaemonOpEvent,
} from "../telemetry/op-telemetry-buffer.js";
import { sanitizeCloneErrorCode } from "../telemetry/native-analytics.js";
import { isPoolRateLimitError } from "../accounts/account-autoswitch.js";
import { clearRolloverTimer, type RolloverTimerSlot } from "../accounts/account-env.js";
import { formatLocalUnreadPrompt } from "../manager/unread-delivery.js";
import { clampTimeoutMs } from "../util/security.js";
import {
  buildCloneMemoryTokenReminderPrompt,
  TokenMilestoneCounter,
  type MemoryTokenTelemetryEvent,
} from "../memory/size-reminder.js";
import { normalizeHandle, type LocalClonesStore } from "./store.js";
import {
  isNonResumeError,
  isResetRequiredError,
  prefixCloneUsageIdentity,
  type CloneManagedSession,
  type CloneProviderQuotaEvent,
  type CloneSessionEvent,
  type CloneTokenUsageEvent,
  type CloneTurnEndedEvent,
} from "./workspace.js";

export interface ActiveCloneEntry {
  agentId: string;
  handle: string;
  readonly pinned: boolean;
  voucher: string;
  session: CloneManagedSession;
  backendId: BuiltinBackendId | null;
  accountId: string | null;
  sessionScope?: string;
  userEnv?: Readonly<Record<string, string | undefined>>;
  hasCustomEndpoint?: boolean;
  pendingAccountRollover?: boolean;
  discardTokenReminder?: boolean;
  configuredModel: string | null;
  observedModel: string | null;
  ephemeralWorkDir: string;
  resumedFromSessionId: string | null;
  sessionEstablished: boolean;
  unsubscribe: () => void;
  busy: boolean;
  sessionActivity?: SessionActivityObservation["status"] | null;
  steeringInFlight: boolean;
  steerReturnedWhileInFlight: boolean;
  inFlightReturnedSteerIds: Set<string>;
  committedSteerReverts: Array<{
    commandId?: string;
    startedAtMs?: number;
    hasUserMessages?: boolean;
    revert: () => void;
  }>;
  workingReported: boolean;
  workingSince: string | null;
  spawnStartedAtMs?: number;
  completedTurnsInSession?: number;
  turnIsCold?: boolean;
  turnTtftRecorded?: boolean;
  turnStartedForCurrentSend: boolean;
  turnStartedAtMs?: number | null;
  turnHasTokenUsage?: boolean;
  turnUsageUnavailable?: boolean;
  turnEndRecorded?: boolean;
  dirty: boolean;
  stopping: boolean;
  flushGen: number;
  consecutiveSendFailures: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  stuckTurnTimer: ReturnType<typeof setTimeout> | null;
  rolloverSlot?: RolloverTimerSlot | null;
  pendingCommit: (() => void) | null;
}

export interface CloneRateLimitRecoveryState {
  agentId: string;
  handle: string;
  backendId: BuiltinBackendId;
  hasCustomEndpoint?: boolean;
  reason?: "rate_limit" | "account_switch";
  phase: "pending_switch" | "pending_prompt" | "attempted";
}

export interface CloneEventHost {
  readonly store: LocalClonesStore;
  readonly idleTimeoutMs: number;
  readonly stuckTurnTimeoutMs: number;
  readonly sendRetryBaseMs: number;
  readonly maxConsecutiveSendFailures: number;
  isClosing(): boolean;
  isCurrentEntry?: (entry: ActiveCloneEntry) => boolean;
  resolveMainHandle(agentId: string): string | null;
  setCloneWorking(entry: ActiveCloneEntry, working: boolean): void;
  wakeMainBot(agentId: string, mainHandle: string): void;
  hibernateEntry(entry: ActiveCloneEntry): Promise<void>;
  onCloneIdle(entry: ActiveCloneEntry): void;
  onCloneModelObserved?: (entry: ActiveCloneEntry) => void;
  fallbackFromStaleResume(entry: ActiveCloneEntry): void;
  terminateCloneWithNotice(agentId: string, handle: string, reasonText: string): Promise<void>;
  postCloneNoticeAndWake(agentId: string, handle: string, mainHandle: string, reasonText: string): Promise<void>;
  onCloneTokenUsage?: (info: CloneTokenUsageEvent) => void;
  onCloneProviderQuota?: (info: CloneProviderQuotaEvent) => void;
  onCloneTurnEnded?: (info: CloneTurnEndedEvent) => void;
  readonly tokenCounters?: Map<string, TokenMilestoneCounter>;
  readonly rateLimitRecovery?: Map<string, CloneRateLimitRecoveryState>;
  onMemoryTokenTelemetry?: (event: MemoryTokenTelemetryEvent) => void;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  onRuntimeSpawnFailed?: (runtimeId: string, reason: string) => void;
  onRuntimeSessionEstablished?: (runtimeId: string) => void;
  onRuntimeError?: (info: {
    agentId: string;
    backendId: BuiltinBackendId;
    code: string;
    message: string;
    accountId?: string | null;
    resetsAt?: string;
    hasCustomEndpoint?: boolean;
  }) => void;
  onError?: (agentId: string, cloneHandle: string, error: unknown) => void;
}

export function cloneEntryKey(agentId: string, handle: string): string {
  return `${agentId}::${normalizeHandle(handle).toLowerCase()}`;
}

const CLONE_RATE_LIMIT_RECOVERY_PROMPT =
  "[System Recovery] Account switched after a rate-limit error. Check your prior work and continue your task.";
const CLONE_ACCOUNT_SWITCH_RECOVERY_PROMPT =
  "[System Recovery] Your previous turn was interrupted (account_switch). "
  + "Check your prior work and continue your task or report what is blocked.";

export function clearCloneTokenCounter(host: CloneEventHost, agentId: string, handle: string): void {
  host.tokenCounters?.delete(cloneEntryKey(agentId, handle));
}

export function clearAgentCloneEventMaps(host: CloneEventHost, keyPrefix: string): void {
  for (const map of [host.tokenCounters, host.rateLimitRecovery] as Array<Map<string, unknown> | undefined>) {
    if (!map) continue;
    for (const k of [...map.keys()]) {
      if (k.startsWith(keyPrefix)) map.delete(k);
    }
  }
}

export function consumeCloneRateLimitRecovery(host: CloneEventHost, agentId: string, handle: string): boolean {
  const rec = host.rateLimitRecovery?.get(cloneEntryKey(agentId, handle));
  if (!rec || rec.phase !== "pending_switch") return false;
  rec.phase = "pending_prompt";
  return true;
}

export function armCloneRecovery(
  host: CloneEventHost,
  entry: ActiveCloneEntry,
  phase: "pending_switch" | "pending_prompt",
  reason: "rate_limit" | "account_switch",
): boolean {
  if (!entry.backendId || entry.hasCustomEndpoint) return false;
  const map = host.rateLimitRecovery;
  const key = cloneEntryKey(entry.agentId, entry.handle);
  if (!map || map.get(key)?.phase === "attempted") return false;
  map.set(key, {
    agentId: entry.agentId,
    handle: entry.handle,
    backendId: entry.backendId,
    hasCustomEndpoint: entry.hasCustomEndpoint,
    reason,
    phase,
  });
  return true;
}

function reportCloneRuntimeError(
  host: CloneEventHost,
  entry: ActiveCloneEntry,
  code: string,
  message: string,
  resetsAt?: string,
): void {
  if (!entry.backendId) return;
  host.onRuntimeError?.({
    agentId: entry.agentId,
    backendId: entry.backendId,
    code,
    message,
    accountId: entry.accountId,
    ...(resetsAt ? { resetsAt } : {}),
    hasCustomEndpoint: Boolean(entry.hasCustomEndpoint),
  });
}

function markCloneRateLimitedIfMatched(
  host: CloneEventHost,
  entry: ActiveCloneEntry,
  code: string,
  message: string,
): void {
  if (entry.backendId && isPoolRateLimitError(entry.backendId, code, message)) {
    armCloneRecovery(host, entry, "pending_switch", "rate_limit");
  }
}

function getCloneTokenCounter(
  host: CloneEventHost,
  agentId: string,
  handle: string,
  create = false,
): TokenMilestoneCounter | undefined {
  const map = host.tokenCounters;
  if (!map) return undefined;
  const key = cloneEntryKey(agentId, handle);
  let counter = map.get(key);
  if (!counter && create) {
    counter = new TokenMilestoneCounter();
    map.set(key, counter);
  }
  return counter;
}

function hasPendingCloneReminder(host: CloneEventHost, entry: ActiveCloneEntry): boolean {
  return (getCloneTokenCounter(host, entry.agentId, entry.handle)?.peek() ?? null) !== null;
}

function commitCloneTokenMilestone(
  host: CloneEventHost,
  counter: TokenMilestoneCounter,
  milestoneTokens: number,
  target: "steer" | "prepend",
): void {
  counter.commit(milestoneTokens);
  try {
    host.onMemoryTokenTelemetry?.({
      surface: "clone",
      target,
      outcome: "ok",
      value: Math.min(Math.max(1, Math.round(milestoneTokens / 1_000)), ANALYTICS_PUBLIC_MAX_VALUE),
    });
  } catch {
    // Fail-open: telemetry errors never disrupt clone delivery.
  }
}

function withCloneReminder(milestone: number | null, unreadText: string): string {
  if (milestone === null) return unreadText;
  const prompt = buildCloneMemoryTokenReminderPrompt(milestone);
  return unreadText ? `${prompt}\n\n${unreadText}` : prompt;
}

export function isCloneEntryWorking(entry: ActiveCloneEntry): boolean {
  return !entry.stopping && (entry.busy || entry.sessionActivity === "running");
}

export function canSteerEntry(entry: ActiveCloneEntry): boolean {
  return entry.busy
    && entry.turnStartedForCurrentSend
    && entry.pendingCommit === null
    && !entry.stopping
    && !entry.pendingAccountRollover
    && entry.session.midTurnDelivery === "steer";
}

export function clearCloneRolloverTimer(entry: ActiveCloneEntry): void {
  clearRolloverTimer(entry.rolloverSlot);
  entry.rolloverSlot = null;
}

export function clearEntryTimers(entry: ActiveCloneEntry): void {
  if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
  if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
  if (entry.stuckTurnTimer) { clearTimeout(entry.stuckTurnTimer); entry.stuckTurnTimer = null; }
  clearCloneRolloverTimer(entry);
}

export function armEntryIdleTimer(host: CloneEventHost, entry: ActiveCloneEntry): void {
  clearEntryIdleTimer(entry);
  if (host.idleTimeoutMs <= 0 || entry.stopping || isCloneEntryWorking(entry)) return;
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null;
    if (entry.stopping || entry.dirty || isCloneEntryWorking(entry)) return;
    void host.hibernateEntry(entry);
  }, clampTimeoutMs(host.idleTimeoutMs));
  entry.idleTimer.unref?.();
}

function formatWatchdogTimeout(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

export function emitCloneTurnEnd(
  host: CloneEventHost,
  entry: ActiveCloneEntry,
  endReason: TurnEndReason,
  errorCode?: string,
): void {
  if (entry.turnEndRecorded) return;
  entry.turnEndRecorded = true;
  const startedAt = entry.turnStartedAtMs ?? null;
  entry.turnStartedAtMs = null;
  entry.turnHasTokenUsage = false;
  entry.turnUsageUnavailable = false;
  const durationMs = startedAt !== null ? Math.max(0, Math.round(performance.now() - startedAt)) : 0;
  try {
    host.onCloneTurnEnded?.({
      agentId: entry.agentId,
      cloneHandle: entry.handle,
      backendId: entry.backendId,
      endReason,
      ...(errorCode ? { errorCode } : {}),
      durationMs,
    });
  } catch {
    // Telemetry hook must never disrupt clone lifecycle.
  }
}

function armEntryStuckTurnTimer(host: CloneEventHost, entry: ActiveCloneEntry): void {
  if (entry.stuckTurnTimer) { clearTimeout(entry.stuckTurnTimer); entry.stuckTurnTimer = null; }
  if (host.stuckTurnTimeoutMs <= 0 || entry.stopping) return;
  entry.stuckTurnTimer = setTimeout(() => {
    entry.stuckTurnTimer = null;
    if (entry.stopping || !entry.busy) return;
    emitCloneTurnEnd(host, entry, "stall_timeout", "stuck_turn");
    void host.terminateCloneWithNotice(
      entry.agentId,
      entry.handle,
      `Local clone @${entry.handle} timed out during a turn after ${formatWatchdogTimeout(host.stuckTurnTimeoutMs)} and was stopped.`,
    );
  }, clampTimeoutMs(host.stuckTurnTimeoutMs));
  entry.stuckTurnTimer.unref?.();
}

function scheduleEntryRetry(host: CloneEventHost, entry: ActiveCloneEntry): void {
  if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
  entry.dirty = true;
  const delay = clampTimeoutMs(host.sendRetryBaseMs * 2 ** (entry.consecutiveSendFailures - 1));
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = null;
    if (!entry.stopping && !entry.busy && entry.dirty) void flushCloneEntry(host, entry);
  }, delay);
  entry.retryTimer.unref?.();
}

function commitPendingDelivery(entry: ActiveCloneEntry): void {
  const commit = entry.pendingCommit;
  entry.pendingCommit = null;
  commit?.();
}

export function handleCloneSessionEvent(
  host: CloneEventHost,
  entry: ActiveCloneEntry,
  event: CloneSessionEvent,
): void {
  if (event.type === "model_observed") {
    if (event.model && event.model !== entry.observedModel) {
      entry.observedModel = event.model;
      host.onCloneModelObserved?.(entry);
    }
    return;
  }
  if (event.type === "token_usage_status") {
    entry.turnUsageUnavailable = event.status === "unavailable";
    return;
  }
  if (event.type === "token_usage") {
    entry.turnHasTokenUsage = true;
    entry.turnUsageUnavailable = false;
    if (event.model && event.model !== entry.observedModel) {
      entry.observedModel = event.model;
      host.onCloneModelObserved?.(entry);
    }
    const prefixedIdentity = event.identity ? prefixCloneUsageIdentity(entry.handle, event.identity) : undefined;
    const backendId = event.backendId ?? entry.backendId;
    if (backendId) {
      const fallbackModel = entry.observedModel ?? entry.configuredModel;
      host.onCloneTokenUsage?.({
        agentId: entry.agentId,
        cloneHandle: entry.handle,
        backendId,
        usage: event.usage,
        model: event.model !== undefined ? event.model : fallbackModel,
        ...(event.byModel && event.byModel.length > 0 ? { byModel: event.byModel } : {}),
        ...(prefixedIdentity ? { identity: prefixedIdentity } : {}),
      });
    }
    if (!entry.discardTokenReminder) {
      const counter = getCloneTokenCounter(host, entry.agentId, entry.handle, true);
      const crossedMilestone = counter?.observe(event.usage, prefixedIdentity) ?? null;
      if (crossedMilestone !== null && canSteerEntry(entry) && !entry.steeringInFlight) {
        void flushCloneEntry(host, entry);
      }
    }
    return;
  }
  if (event.type === "rate_limits") {
    const backendId = event.backendId ?? entry.backendId;
    if (backendId) {
      host.onCloneProviderQuota?.({
        agentId: entry.agentId,
        cloneHandle: entry.handle,
        backendId,
        quota: event.quota,
        accountId: entry.accountId,
      });
    }
    return;
  }
  if (entry.stopping || host.isCurrentEntry?.(entry) === false) return;

  switch (event.type) {
    case "session_activity": {
      const wasWorking = isCloneEntryWorking(entry);
      entry.sessionActivity = event.observation.status;
      if (entry.busy || entry.steeringInFlight) return;
      if (isCloneEntryWorking(entry) === wasWorking) return;
      settleCloneIdleIfReady(host, entry);
      return;
    }
    case "session_started": {
      if (!entry.sessionEstablished && entry.backendId) {
        host.onRuntimeSessionEstablished?.(entry.backendId);
      }
      if (entry.resumedFromSessionId !== null && event.externalSessionId !== entry.resumedFromSessionId) {
        clearCloneTokenCounter(host, entry.agentId, entry.handle);
      }
      entry.sessionEstablished = true;
      host.store.setCloneExternalSessionId(
        entry.agentId,
        entry.handle,
        event.externalSessionId,
        entry.backendId ?? undefined,
        entry.accountId,
        entry.sessionScope,
      );
      if (entry.busy && entry.turnStartedForCurrentSend) {
        commitPendingDelivery(entry);
        if ((entry.dirty || hasPendingCloneReminder(host, entry)) && canSteerEntry(entry) && !entry.steeringInFlight) {
          void flushCloneEntry(host, entry);
        }
      }
      return;
    }
    case "turn_started": {
      if (!entry.busy) return;
      entry.turnStartedForCurrentSend = true;
      entry.consecutiveSendFailures = 0;
      // Defer delivery commit on resumed sessions until handshake (`session_started` / `turn_completed`)
      // so a pre-handshake stale `--resume` crash never drops the waking unread message.
      if (entry.resumedFromSessionId === null || entry.sessionEstablished) {
        commitPendingDelivery(entry);
      }
      armEntryStuckTurnTimer(host, entry);
      if ((entry.dirty || hasPendingCloneReminder(host, entry)) && canSteerEntry(entry) && !entry.steeringInFlight) {
        void flushCloneEntry(host, entry);
      }
      return;
    }
    case "turn_activity": {
      if (entry.busy) {
        armEntryStuckTurnTimer(host, entry);
        if (event.output === true && !entry.turnTtftRecorded) {
          entry.turnTtftRecorded = true;
          const isCold = entry.turnIsCold === true;
          const startedAt = isCold
            ? (entry.spawnStartedAtMs ?? entry.turnStartedAtMs)
            : entry.turnStartedAtMs;
          entry.spawnStartedAtMs = undefined;
          emitBotTtft(
            host.onOpTelemetry,
            "local_clone",
            isCold ? "cold" : "warm",
            clampBotOpDurationMs(startedAt, performance.now()),
          );
        }
      }
      return;
    }
    case "steer_returned": {
      let reverted: ActiveCloneEntry["committedSteerReverts"][number] | undefined;
      if (event.commandId) {
        const idx = entry.committedSteerReverts.findIndex((item) => item.commandId === event.commandId);
        if (idx >= 0) {
          reverted = entry.committedSteerReverts.splice(idx, 1)[0];
        } else if (entry.steeringInFlight) {
          entry.inFlightReturnedSteerIds.add(event.commandId);
          return;
        } else {
          let untaggedIdx = -1;
          for (let i = entry.committedSteerReverts.length - 1; i >= 0; i -= 1) {
            if (entry.committedSteerReverts[i]?.commandId === undefined) {
              untaggedIdx = i;
              break;
            }
          }
          if (untaggedIdx < 0) return;
          reverted = entry.committedSteerReverts.splice(untaggedIdx, 1)[0];
        }
      } else if (entry.steeringInFlight) {
        entry.steerReturnedWhileInFlight = true;
      } else {
        reverted = entry.committedSteerReverts.pop();
      }
      reverted?.revert();
      if (reverted?.hasUserMessages) {
        emitBotSteer(
          host.onOpTelemetry,
          "local_clone",
          "cancelled",
          clampBotOpDurationMs(reverted.startedAtMs, performance.now()),
          "steer_returned",
        );
      }
      entry.dirty = true;
      if (!entry.busy && !entry.steeringInFlight) {
        void flushCloneEntry(host, entry);
      }
      return;
    }
    case "turn_completed": {
      if (!entry.busy) return;
      entry.sessionEstablished = true;
      if (entry.stuckTurnTimer) { clearTimeout(entry.stuckTurnTimer); entry.stuckTurnTimer = null; }
      if (entry.steeringInFlight && entry.pendingAccountRollover) entry.flushGen += 1;
      entry.consecutiveSendFailures = 0;
      const unsupportedBackend = entry.backendId !== null
        && tokenUsageCapability(entry.backendId) !== "supported";
      const endReason: TurnEndReason = event.interrupted
        ? "interrupted"
        : entry.turnHasTokenUsage
          ? "completed"
          : (entry.turnUsageUnavailable || unsupportedBackend)
            ? "usage_unavailable"
            : "completed_no_usage";
      emitCloneTurnEnd(host, entry, endReason);
      commitPendingDelivery(entry);
      const recoveryKey = cloneEntryKey(entry.agentId, entry.handle);
      if (event.interrupted && entry.pendingAccountRollover) {
        if (host.rateLimitRecovery?.get(recoveryKey)?.phase === "attempted") {
          host.rateLimitRecovery.delete(recoveryKey);
        } else if (!host.store.hasUndeliveredForClone(entry.agentId, entry.handle)) {
          armCloneRecovery(host, entry, "pending_switch", "account_switch");
        }
      } else {
        host.rateLimitRecovery?.delete(recoveryKey);
      }
      entry.busy = false;
      entry.completedTurnsInSession = (entry.completedTurnsInSession ?? 0) + 1;
      entry.turnTtftRecorded = false;
      entry.turnStartedForCurrentSend = false;
      settleCloneTurnEnd(host, entry);
      return;
    }
    case "turn_failed": {
      if (!entry.busy) return;
      const errCode = typeof event.code === "string" ? event.code : "turn_failed";
      markCloneRateLimitedIfMatched(host, entry, errCode, event.reason);
      reportCloneRuntimeError(host, entry, errCode, event.reason, event.resetsAt);
      if (!entry.sessionEstablished && entry.backendId && typeof event.code === "string") {
        host.onRuntimeSpawnFailed?.(entry.backendId, event.code);
      }
      if (entry.stuckTurnTimer) { clearTimeout(entry.stuckTurnTimer); entry.stuckTurnTimer = null; }
      entry.flushGen += 1;
      const failedBeforeStart = !entry.turnStartedForCurrentSend;
      if (
        entry.resumedFromSessionId !== null
        && !entry.sessionEstablished
        && isResetRequiredError(event)
      ) {
        host.fallbackFromStaleResume(entry);
        return;
      }
      emitCloneTurnEnd(host, entry, "errored", sanitizeCloneErrorCode(errCode, "errored"));
      entry.spawnStartedAtMs = undefined;
      entry.pendingCommit = null;
      entry.busy = false;
      entry.turnStartedForCurrentSend = false;
      if (failedBeforeStart) {
        if (!isCloneEntryWorking(entry)) host.setCloneWorking(entry, false);
        host.onError?.(entry.agentId, entry.handle, new Error(event.reason));
        if (entry.pendingAccountRollover) {
          entry.dirty = true;
          settleCloneIdleIfReady(host, entry);
          return;
        }
        entry.consecutiveSendFailures += 1;
        if (entry.consecutiveSendFailures >= host.maxConsecutiveSendFailures) {
          void host.terminateCloneWithNotice(
            entry.agentId,
            entry.handle,
            `Local clone @${entry.handle} failed repeatedly (${event.reason}) and was stopped.`,
          );
          return;
        }
        scheduleEntryRetry(host, entry);
        return;
      }
      host.onError?.(entry.agentId, entry.handle, new Error(event.reason));
      if (!host.isClosing()) {
        const mainHandle = host.resolveMainHandle(entry.agentId);
        if (mainHandle) {
          void host.postCloneNoticeAndWake(
            entry.agentId,
            entry.handle,
            mainHandle,
            `Local clone @${entry.handle} hit a mid-turn error (${event.reason}) and is now idle.`,
          );
        }
      }
      settleCloneTurnEnd(host, entry);
      return;
    }
    case "session_closed": {
      entry.sessionActivity = null;
      if (typeof event.code === "string") {
        reportCloneRuntimeError(host, entry, event.code, event.reason, event.resetsAt);
      }
      if (!entry.sessionEstablished && entry.backendId && typeof event.code === "string") {
        host.onRuntimeSpawnFailed?.(entry.backendId, event.code);
      }
      if (
        entry.resumedFromSessionId !== null
        && !entry.sessionEstablished
        && (isResetRequiredError(event) || !isNonResumeError(event))
      ) {
        host.fallbackFromStaleResume(entry);
        return;
      }
      if (entry.busy) {
        emitCloneTurnEnd(
          host,
          entry,
          "abnormal_exit",
          sanitizeCloneErrorCode(event.code, "abnormal_exit"),
        );
      }
      void host.terminateCloneWithNotice(
        entry.agentId,
        entry.handle,
        `Local clone @${entry.handle} exited unexpectedly (${event.reason}).`,
      );
      return;
    }
  }
}

function clearEntryIdleTimer(entry: ActiveCloneEntry): void {
  if (!entry.idleTimer) return;
  clearTimeout(entry.idleTimer);
  entry.idleTimer = null;
}

function settleCloneIdleIfReady(host: CloneEventHost, entry: ActiveCloneEntry): void {
  if (isCloneEntryWorking(entry)) {
    clearEntryIdleTimer(entry);
    host.setCloneWorking(entry, true);
    return;
  }
  host.setCloneWorking(entry, false);
  armEntryIdleTimer(host, entry);
  host.onCloneIdle(entry);
}

function settleCloneTurnEnd(host: CloneEventHost, entry: ActiveCloneEntry): void {
  if (entry.dirty && !entry.steeringInFlight && !entry.pendingAccountRollover) {
    void flushCloneEntry(host, entry);
  }
  if (!entry.busy && !entry.steeringInFlight) {
    settleCloneIdleIfReady(host, entry);
  }
}

export async function flushCloneEntry(host: CloneEventHost, entry: ActiveCloneEntry): Promise<void> {
  if (entry.stopping) return;
  if (entry.busy) {
    if (!canSteerEntry(entry) || entry.steeringInFlight) return;
    const pulled = host.store.issueUnreadBatch(entry.agentId, entry.handle, { isMain: false, max: 20 });
    const counter = getCloneTokenCounter(host, entry.agentId, entry.handle);
    const pendingMilestone = counter?.peek() ?? null;
    if (pulled.messages.length === 0 && pendingMilestone === null) {
      entry.dirty = false;
      return;
    }
    const gen = entry.flushGen;
    let steerRefused = false;
    entry.steeringInFlight = true;
    entry.steerReturnedWhileInFlight = false;
    entry.inFlightReturnedSteerIds.clear();
    entry.dirty = pulled.hasMore;
    const unreadText = pulled.messages.length > 0
      ? formatLocalUnreadPrompt(pulled.messages, pulled.hasMore, pulled.ackBeaconId)
      : "";
    const text = withCloneReminder(pendingMilestone, unreadText);
    const abortIfStale = (): boolean => {
      if (entry.stopping) return true;
      if (entry.flushGen === gen) return false;
      if (pulled.messages.length > 0) entry.dirty = true;
      return true;
    };
    const steerStartedAtMs = performance.now();
    const recordSteer = (outcome: "ok" | "cancelled" | "error", errorCode?: string): void => {
      if (pulled.messages.length === 0) return;
      emitBotSteer(
        host.onOpTelemetry,
        "local_clone",
        outcome,
        clampBotOpDurationMs(steerStartedAtMs, performance.now()),
        errorCode,
        "send_failed",
      );
    };
    try {
      const outcome = await entry.session.send({ text, steer: true });
      if (abortIfStale()) return;
      const returnedThisSteer = entry.steerReturnedWhileInFlight
        || Boolean(outcome?.commandId && entry.inFlightReturnedSteerIds.has(outcome.commandId));
      if (returnedThisSteer || (outcome && outcome.delivered === false)) {
        steerRefused = true;
        recordSteer("cancelled", returnedThisSteer ? "steer_returned" : "steer_refused");
        if (pulled.messages.length > 0) entry.dirty = true;
        return;
      }
      recordSteer("ok");
      if (pulled.messages.length > 0) {
        pulled.commitDelivery();
        host.rateLimitRecovery?.delete(cloneEntryKey(entry.agentId, entry.handle));
      }
      if (counter && pendingMilestone !== null) {
        commitCloneTokenMilestone(host, counter, pendingMilestone, "steer");
      }
      entry.committedSteerReverts.push({
        ...(outcome?.commandId ? { commandId: outcome.commandId } : {}),
        startedAtMs: steerStartedAtMs,
        hasUserMessages: pulled.messages.length > 0,
        revert: () => {
          if (pulled.messages.length > 0) pulled.revertDelivery();
          if (counter && pendingMilestone !== null) counter.revert(pendingMilestone);
        },
      });
      if (entry.committedSteerReverts.length > 64) entry.committedSteerReverts.shift();
      if (entry.busy) armEntryStuckTurnTimer(host, entry);
    } catch (err) {
      if (abortIfStale()) return;
      steerRefused = true;
      const errCode = typeof (err as { code?: unknown } | undefined)?.code === "string"
        ? (err as { code: string }).code
        : "send_failed";
      recordSteer("error", errCode);
      if (pulled.messages.length > 0) entry.dirty = true;
      host.onError?.(entry.agentId, entry.handle, err);
    } finally {
      entry.steeringInFlight = false;
      entry.steerReturnedWhileInFlight = false;
      entry.inFlightReturnedSteerIds.clear();
      if (!entry.stopping) {
        if (
          !entry.pendingAccountRollover
          && (entry.dirty || (entry.busy && hasPendingCloneReminder(host, entry)))
        ) {
          if (!entry.busy || (!steerRefused && canSteerEntry(entry))) {
            void flushCloneEntry(host, entry);
          }
        } else if (!entry.busy) {
          settleCloneIdleIfReady(host, entry);
        }
      }
    }
    return;
  }
  if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
  clearEntryIdleTimer(entry);
  if (entry.pendingAccountRollover) {
    entry.dirty = true;
    settleCloneIdleIfReady(host, entry);
    return;
  }

  const key = cloneEntryKey(entry.agentId, entry.handle);
  const pulled = host.store.issueUnreadBatch(entry.agentId, entry.handle, {
    isMain: false,
    max: 20,
    autoAck: true,
  });
  const recovery = host.rateLimitRecovery?.get(key);
  const hasRecoveryPrompt = recovery?.phase === "pending_prompt";
  if (pulled.messages.length === 0 && !hasRecoveryPrompt) {
    entry.dirty = false;
    settleCloneIdleIfReady(host, entry);
    return;
  }
  if (pulled.messages.length > 0) {
    host.rateLimitRecovery?.delete(key);
  } else if (recovery) {
    recovery.phase = "attempted";
  }

  const counter = getCloneTokenCounter(host, entry.agentId, entry.handle);
  const pendingMilestone = counter?.peek() ?? null;
  const gen = ++entry.flushGen;
  entry.dirty = pulled.hasMore;
  entry.busy = true;
  entry.turnStartedForCurrentSend = false;
  entry.turnIsCold = entry.spawnStartedAtMs !== undefined && (entry.completedTurnsInSession ?? 0) === 0;
  entry.turnTtftRecorded = false;
  entry.turnStartedAtMs = performance.now();
  entry.turnHasTokenUsage = false;
  entry.turnUsageUnavailable = false;
  entry.turnEndRecorded = false;
  entry.pendingCommit = () => {
    if (pulled.messages.length > 0) pulled.commitDelivery();
    if (counter && pendingMilestone !== null) {
      commitCloneTokenMilestone(host, counter, pendingMilestone, "prepend");
    }
  };
  host.setCloneWorking(entry, true);
  armEntryStuckTurnTimer(host, entry);

  const unreadText = pulled.messages.length > 0
    ? formatLocalUnreadPrompt(pulled.messages, pulled.hasMore, pulled.ackBeaconId)
    : "";
  const recoveryPrompt = recovery?.reason === "account_switch"
    ? CLONE_ACCOUNT_SWITCH_RECOVERY_PROMPT
    : CLONE_RATE_LIMIT_RECOVERY_PROMPT;
  const text = withCloneReminder(pendingMilestone, unreadText || recoveryPrompt);

  try {
    await entry.session.send({ text });
    if (entry.stopping || entry.flushGen !== gen) return;
  } catch (err) {
    if (entry.stopping || entry.flushGen !== gen) return;
    if (!entry.sessionEstablished && entry.backendId) {
      const code = (err as { code?: unknown } | undefined)?.code;
      if (typeof code === "string") host.onRuntimeSpawnFailed?.(entry.backendId, code);
    }
    const fatal = Boolean((err as { fatal?: unknown })?.fatal);
    if (
      entry.resumedFromSessionId !== null
      && !entry.sessionEstablished
      && (isResetRequiredError(err) || (fatal && !isNonResumeError(err)))
    ) {
      host.fallbackFromStaleResume(entry);
      return;
    }
    if (entry.stuckTurnTimer) { clearTimeout(entry.stuckTurnTimer); entry.stuckTurnTimer = null; }
    emitCloneTurnEnd(host, entry, "errored");
    entry.spawnStartedAtMs = undefined;
    entry.pendingCommit = null;
    entry.busy = false;
    entry.turnStartedForCurrentSend = false;
    if (!isCloneEntryWorking(entry)) host.setCloneWorking(entry, false);
    host.onError?.(entry.agentId, entry.handle, err);
    if (entry.pendingAccountRollover) {
      entry.dirty = true;
      settleCloneIdleIfReady(host, entry);
      return;
    }

    const msg = err instanceof Error ? err.message : String(err);
    const errCode = typeof (err as { code?: unknown } | undefined)?.code === "string"
      ? (err as { code: string }).code
      : "send_failed";
    const errResetsAt = typeof (err as { resetsAt?: unknown } | undefined)?.resetsAt === "string"
      ? (err as { resetsAt: string }).resetsAt
      : undefined;
    markCloneRateLimitedIfMatched(host, entry, errCode, msg);
    reportCloneRuntimeError(host, entry, errCode, msg, errResetsAt);
    if (entry.stopping) return;
    if (entry.pendingAccountRollover) {
      entry.dirty = true;
      settleCloneIdleIfReady(host, entry);
      return;
    }
    entry.consecutiveSendFailures += 1;
    if (fatal || entry.consecutiveSendFailures >= host.maxConsecutiveSendFailures) {
      await host.terminateCloneWithNotice(
        entry.agentId,
        entry.handle,
        `Local clone @${entry.handle} could not accept work (${msg}) and was stopped.`,
      );
      return;
    }
    scheduleEntryRetry(host, entry);
  }
}
