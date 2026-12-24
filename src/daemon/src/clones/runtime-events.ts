import type { BuiltinBackendId } from "@alook/agent-driver";
import { formatLocalUnreadPrompt } from "./prompt.js";
import {
  formatCloudSidechatWakePrompt,
  type PendingCloudWakeNotice,
} from "./sidechat.js";
import type { LocalClonesStore } from "./store.js";
import {
  isNonResumeError,
  isResetRequiredError,
  prefixCloneUsageIdentity,
  type CloneManagedSession,
  type CloneProviderQuotaEvent,
  type CloneSessionEvent,
  type CloneTokenUsageEvent,
} from "./workspace.js";

export interface ActiveCloneEntry {
  agentId: string;
  handle: string;
  readonly pinned: boolean;
  voucher: string;
  session: CloneManagedSession;
  backendId: BuiltinBackendId | null;
  accountId: string | null;
  pendingAccountRollover?: boolean;
  configuredModel: string | null;
  observedModel: string | null;
  ephemeralWorkDir: string;
  resumedFromSessionId: string | null;
  sessionEstablished: boolean;
  unsubscribe: () => void;
  busy: boolean;
  steeringInFlight: boolean;
  steerReturnedWhileInFlight: boolean;
  committedSteerReverts: Array<() => void>;
  workingReported: boolean;
  workingSince: string | null;
  turnStartedForCurrentSend: boolean;
  dirty: boolean;
  stopping: boolean;
  flushGen: number;
  consecutiveSendFailures: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  stuckTurnTimer: ReturnType<typeof setTimeout> | null;
  pendingCommit: (() => void) | null;
  pendingCloudWake: PendingCloudWakeNotice | null;
  pendingSteerCloudWake: PendingCloudWakeNotice | null;
}

export interface CloneEventHost {
  readonly store: LocalClonesStore;
  readonly idleTimeoutMs: number;
  readonly stuckTurnTimeoutMs: number;
  readonly sendRetryBaseMs: number;
  readonly maxConsecutiveSendFailures: number;
  isClosing(): boolean;
  resolveMainHandle(agentId: string): string | null;
  setCloneWorking(entry: ActiveCloneEntry, working: boolean): void;
  wakeMainBot(agentId: string, mainHandle: string): void;
  hibernateEntry(entry: ActiveCloneEntry): Promise<void>;
  onCloneIdle(entry: ActiveCloneEntry): void;
  onCloneModelObserved?: (entry: ActiveCloneEntry) => void;
  fallbackFromStaleResume(entry: ActiveCloneEntry): void;
  terminateCloneWithNotice(agentId: string, handle: string, reasonText: string): Promise<void>;
  postCloneNoticeAndWake(agentId: string, handle: string, mainHandle: string, reasonText: string): Promise<void>;
  takePendingCloudWake?(agentId: string, handle: string): PendingCloudWakeNotice | null;
  restorePendingCloudWake?(agentId: string, handle: string, notice: PendingCloudWakeNotice): void;
  onCloneTokenUsage?: (info: CloneTokenUsageEvent) => void;
  onCloneProviderQuota?: (info: CloneProviderQuotaEvent) => void;
  onRuntimeSpawnFailed?: (runtimeId: string, reason: string) => void;
  onRuntimeSessionEstablished?: (runtimeId: string) => void;
  onRuntimeError?: (info: { agentId: string; backendId: BuiltinBackendId; code: string; message: string; accountId?: string | null }) => void;
  onError?: (agentId: string, cloneHandle: string, error: unknown) => void;
}

export function canSteerEntry(entry: ActiveCloneEntry): boolean {
  return entry.busy
    && entry.turnStartedForCurrentSend
    && entry.pendingCommit === null
    && entry.pendingCloudWake === null
    && !entry.stopping
    && entry.session.midTurnDelivery === "steer";
}

export function clearEntryTimers(entry: ActiveCloneEntry): void {
  if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
  if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
  if (entry.stuckTurnTimer) { clearTimeout(entry.stuckTurnTimer); entry.stuckTurnTimer = null; }
}

export function armEntryIdleTimer(host: CloneEventHost, entry: ActiveCloneEntry): void {
  if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
  if (host.idleTimeoutMs <= 0 || entry.stopping || entry.busy) return;
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null;
    if (entry.stopping || entry.busy || entry.dirty) return;
    void host.hibernateEntry(entry);
  }, host.idleTimeoutMs);
  entry.idleTimer.unref?.();
}

function formatWatchdogTimeout(ms: number): string {
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}

export function armEntryStuckTurnTimer(host: CloneEventHost, entry: ActiveCloneEntry): void {
  if (entry.stuckTurnTimer) { clearTimeout(entry.stuckTurnTimer); entry.stuckTurnTimer = null; }
  if (host.stuckTurnTimeoutMs <= 0 || entry.stopping) return;
  entry.stuckTurnTimer = setTimeout(() => {
    entry.stuckTurnTimer = null;
    if (entry.stopping || !entry.busy) return;
    void host.terminateCloneWithNotice(
      entry.agentId,
      entry.handle,
      `Local clone @${entry.handle} timed out during a turn after ${formatWatchdogTimeout(host.stuckTurnTimeoutMs)} and was stopped.`,
    );
  }, host.stuckTurnTimeoutMs);
  entry.stuckTurnTimer.unref?.();
}

function scheduleEntryRetry(host: CloneEventHost, entry: ActiveCloneEntry): void {
  if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
  entry.dirty = true;
  const delay = host.sendRetryBaseMs * 2 ** (entry.consecutiveSendFailures - 1);
  entry.retryTimer = setTimeout(() => {
    entry.retryTimer = null;
    if (!entry.stopping && !entry.busy && entry.dirty) void flushCloneEntry(host, entry);
  }, delay);
  entry.retryTimer.unref?.();
}

function commitPendingDelivery(entry: ActiveCloneEntry): void {
  const commit = entry.pendingCommit;
  entry.pendingCommit = null;
  entry.pendingCloudWake = null;
  commit?.();
}

export function rollbackPendingCloudWake(
  host: CloneEventHost,
  entry: ActiveCloneEntry,
  options?: { includeSteer?: boolean },
): void {
  const pending = entry.pendingCloudWake;
  entry.pendingCloudWake = null;
  if (pending) host.restorePendingCloudWake?.(entry.agentId, entry.handle, pending);
  if (options?.includeSteer) {
    const pendingSteer = entry.pendingSteerCloudWake;
    entry.pendingSteerCloudWake = null;
    if (pendingSteer) host.restorePendingCloudWake?.(entry.agentId, entry.handle, pendingSteer);
  }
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
  if (event.type === "token_usage") {
    if (event.model && event.model !== entry.observedModel) {
      entry.observedModel = event.model;
      host.onCloneModelObserved?.(entry);
    }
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
        ...(event.identity ? { identity: prefixCloneUsageIdentity(entry.handle, event.identity) } : {}),
      });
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
  if (entry.stopping) return;

  switch (event.type) {
    case "session_started": {
      if (!entry.sessionEstablished && entry.backendId) {
        host.onRuntimeSessionEstablished?.(entry.backendId);
      }
      entry.sessionEstablished = true;
      host.store.setCloneExternalSessionId(
        entry.agentId,
        entry.handle,
        event.externalSessionId,
        entry.backendId ?? undefined,
      );
      if (entry.busy && entry.turnStartedForCurrentSend) {
        commitPendingDelivery(entry);
        if (entry.dirty && canSteerEntry(entry) && !entry.steeringInFlight) {
          void flushCloneEntry(host, entry);
        }
      }
      return;
    }
    case "turn_started": {
      if (!entry.busy) return;
      entry.turnStartedForCurrentSend = true;
      entry.consecutiveSendFailures = 0;
      entry.committedSteerReverts.length = 0;
      // Defer delivery commit on resumed sessions until handshake (`session_started` / `turn_completed`)
      // so a pre-handshake stale `--resume` crash never drops the waking unread message.
      if (entry.resumedFromSessionId === null || entry.sessionEstablished) {
        commitPendingDelivery(entry);
      }
      armEntryStuckTurnTimer(host, entry);
      if (entry.dirty && canSteerEntry(entry) && !entry.steeringInFlight) {
        void flushCloneEntry(host, entry);
      }
      return;
    }
    case "turn_activity": {
      if (entry.busy) armEntryStuckTurnTimer(host, entry);
      return;
    }
    case "steer_returned": {
      if (entry.steeringInFlight) {
        entry.steerReturnedWhileInFlight = true;
      } else {
        entry.committedSteerReverts.pop()?.();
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
      entry.consecutiveSendFailures = 0;
      commitPendingDelivery(entry);
      entry.busy = false;
      entry.turnStartedForCurrentSend = false;
      if (entry.dirty && !entry.steeringInFlight) {
        void flushCloneEntry(host, entry);
      }
      if (!entry.busy) {
        host.setCloneWorking(entry, false);
        armEntryIdleTimer(host, entry);
        host.onCloneIdle(entry);
      }
      return;
    }
    case "turn_failed": {
      if (!entry.busy) return;
      if (entry.backendId) {
        host.onRuntimeError?.({
          agentId: entry.agentId,
          backendId: entry.backendId,
          code: typeof event.code === "string" ? event.code : "turn_failed",
          message: event.reason,
          accountId: entry.accountId,
        });
      }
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
        rollbackPendingCloudWake(host, entry);
        host.fallbackFromStaleResume(entry);
        return;
      }
      rollbackPendingCloudWake(host, entry);
      entry.pendingCommit = null;
      entry.busy = false;
      entry.turnStartedForCurrentSend = false;
      if (failedBeforeStart) {
        host.setCloneWorking(entry, false);
        host.onError?.(entry.agentId, entry.handle, new Error(event.reason));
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
      if (entry.dirty) {
        void flushCloneEntry(host, entry);
      }
      if (!entry.busy) {
        host.setCloneWorking(entry, false);
        armEntryIdleTimer(host, entry);
        host.onCloneIdle(entry);
      }
      return;
    }
    case "session_closed": {
      if (!entry.sessionEstablished && entry.backendId && typeof event.code === "string") {
        host.onRuntimeSpawnFailed?.(entry.backendId, event.code);
      }
      if (
        entry.resumedFromSessionId !== null
        && !entry.sessionEstablished
        && (isResetRequiredError(event) || !isNonResumeError(event))
      ) {
        rollbackPendingCloudWake(host, entry);
        host.fallbackFromStaleResume(entry);
        return;
      }
      rollbackPendingCloudWake(host, entry);
      void host.terminateCloneWithNotice(
        entry.agentId,
        entry.handle,
        `Local clone @${entry.handle} exited unexpectedly (${event.reason}).`,
      );
      return;
    }
  }
}

export async function flushCloneEntry(host: CloneEventHost, entry: ActiveCloneEntry): Promise<void> {
  if (entry.stopping) return;
  const combinePrompts = (localText: string | null, cloudWake: PendingCloudWakeNotice | null): string => {
    const cloudText = cloudWake ? formatCloudSidechatWakePrompt(cloudWake) : null;
    if (localText && cloudText) return `${cloudText}\n\n${localText}`;
    return cloudText ?? localText ?? "";
  };
  if (entry.busy) {
    if (!canSteerEntry(entry) || entry.steeringInFlight) return;
    const pulled = host.store.issueUnreadBatch(entry.agentId, entry.handle, { isMain: false, max: 20 });
    const cloudWake = host.takePendingCloudWake?.(entry.agentId, entry.handle) ?? null;
    if (pulled.messages.length === 0 && !cloudWake) {
      entry.dirty = false;
      return;
    }
    const gen = entry.flushGen;
    let steerRefused = false;
    entry.steeringInFlight = true;
    entry.steerReturnedWhileInFlight = false;
    entry.pendingSteerCloudWake = cloudWake;
    entry.dirty = pulled.hasMore;
    const clearPendingSteer = () => {
      if (entry.pendingSteerCloudWake === cloudWake) entry.pendingSteerCloudWake = null;
    };
    const localText = pulled.messages.length > 0
      ? formatLocalUnreadPrompt(pulled.messages, pulled.hasMore, pulled.ackBeaconId)
      : null;
    const text = combinePrompts(localText, cloudWake);
    try {
      const outcome = await entry.session.send({ text, steer: true });
      clearPendingSteer();
      if (entry.stopping || entry.flushGen !== gen) {
        if (!entry.stopping && cloudWake) {
          host.restorePendingCloudWake?.(entry.agentId, entry.handle, cloudWake);
          entry.dirty = true;
        }
        return;
      }
      if (entry.steerReturnedWhileInFlight || (outcome && outcome.delivered === false)) {
        if (cloudWake) host.restorePendingCloudWake?.(entry.agentId, entry.handle, cloudWake);
        steerRefused = true;
        entry.dirty = true;
        return;
      }
      if (pulled.messages.length > 0) pulled.commitDelivery();
      if (pulled.messages.length > 0 || cloudWake) {
        const revertLocal = pulled.messages.length > 0 ? pulled.revertDelivery : null;
        entry.committedSteerReverts.push(() => {
          revertLocal?.();
          if (cloudWake) host.restorePendingCloudWake?.(entry.agentId, entry.handle, cloudWake);
        });
        if (entry.committedSteerReverts.length > 64) entry.committedSteerReverts.shift();
      }
      if (entry.busy) armEntryStuckTurnTimer(host, entry);
    } catch (err) {
      clearPendingSteer();
      if (entry.stopping || entry.flushGen !== gen) {
        if (!entry.stopping && cloudWake) {
          host.restorePendingCloudWake?.(entry.agentId, entry.handle, cloudWake);
          entry.dirty = true;
        }
        return;
      }
      if (cloudWake) host.restorePendingCloudWake?.(entry.agentId, entry.handle, cloudWake);
      steerRefused = true;
      entry.dirty = true;
      host.onError?.(entry.agentId, entry.handle, err);
    } finally {
      entry.steeringInFlight = false;
      entry.steerReturnedWhileInFlight = false;
      if (!entry.stopping && entry.dirty) {
        if (!entry.busy || (!steerRefused && canSteerEntry(entry))) {
          void flushCloneEntry(host, entry);
        }
      }
    }
    return;
  }
  if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
  if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }

  const pulled = host.store.issueUnreadBatch(entry.agentId, entry.handle, {
    isMain: false,
    max: 20,
    autoAck: true,
  });
  const cloudWake = host.takePendingCloudWake?.(entry.agentId, entry.handle) ?? null;
  if (pulled.messages.length === 0 && !cloudWake) {
    entry.dirty = false;
    armEntryIdleTimer(host, entry);
    host.onCloneIdle(entry);
    return;
  }

  const gen = ++entry.flushGen;
  entry.dirty = pulled.hasMore;
  entry.busy = true;
  entry.turnStartedForCurrentSend = false;
  entry.pendingCommit = pulled.messages.length > 0 ? pulled.commitDelivery : null;
  entry.pendingCloudWake = cloudWake;
  host.setCloneWorking(entry, true);
  armEntryStuckTurnTimer(host, entry);

  const localText = pulled.messages.length > 0
    ? formatLocalUnreadPrompt(pulled.messages, pulled.hasMore, pulled.ackBeaconId)
    : null;
  const text = combinePrompts(localText, cloudWake);

  try {
    await entry.session.send({ text });
    if (entry.stopping || entry.flushGen !== gen) return;
  } catch (err) {
    if (entry.stopping || entry.flushGen !== gen) return;
    rollbackPendingCloudWake(host, entry);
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
    entry.pendingCommit = null;
    entry.busy = false;
    entry.turnStartedForCurrentSend = false;
    host.setCloneWorking(entry, false);
    host.onError?.(entry.agentId, entry.handle, err);

    entry.consecutiveSendFailures += 1;
    if (fatal || entry.consecutiveSendFailures >= host.maxConsecutiveSendFailures) {
      const msg = err instanceof Error ? err.message : String(err);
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
