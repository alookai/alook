import type { BuiltinBackendId } from "@alook/agent-driver";
import { tryActiveAccountId, usesManagedAccountPool } from "../accounts/account-env.js";
import {
  ACCOUNT_ROLLOVER_GRACE_MS,
  ACCOUNT_ROLLOVER_IMMEDIATE_GRACE_MS,
  type RolloverBackendSessionsOptions,
} from "../manager/manager-trace-types.js";
import { clampTimeoutMs } from "../util/security.js";
import { computeCloneExpiryAt } from "./clone-snapshots.js";
import {
  armCloneRecovery,
  clearCloneRolloverTimer,
  clearCloneTokenCounter,
  consumeCloneRateLimitRecovery,
  flushCloneEntry,
  isCloneEntryWorking,
  type ActiveCloneEntry,
} from "./runtime-events.js";
import { resolveCloneEffectiveBackend, type CloneLifecycleHost } from "./runtime-lifecycle.js";

export interface CloneRolloverResult {
  rolledOver: number;
  deferred: number;
  recovered: number;
}

function isCloneOnActiveAccount(host: CloneLifecycleHost, entry: ActiveCloneEntry): boolean {
  if (!entry.backendId) return false;
  const currentAccountId = tryActiveAccountId(
    host.activeAccountIdFor,
    entry.backendId,
    Boolean(entry.hasCustomEndpoint),
  );
  return currentAccountId !== undefined && currentAccountId === entry.accountId;
}

function cancelCloneRolloverOnActiveAccount(host: CloneLifecycleHost, entry: ActiveCloneEntry): void {
  entry.pendingAccountRollover = false;
  clearCloneRolloverTimer(entry);
  const key = host.entryKey(entry.agentId, entry.handle);
  const rec = host.eventHost.rateLimitRecovery?.get(key);
  const hasInterruptedSwitch = rec?.reason === "account_switch" && rec.phase !== "attempted";
  const canResumeLive = !entry.stopping && !entry.busy && !entry.steeringInFlight;
  if (hasInterruptedSwitch) {
    if (canResumeLive) {
      rec.phase = "pending_prompt";
    } else {
      host.eventHost.rateLimitRecovery?.delete(key);
    }
  }
  if (
    canResumeLive
    && (
      hasInterruptedSwitch
      || entry.dirty
      || host.store.hasUndeliveredForClone(entry.agentId, entry.handle)
    )
  ) {
    void flushCloneEntry(host.eventHost, entry);
  }
}

function hibernateEntryForRollover(
  host: CloneLifecycleHost,
  entry: ActiveCloneEntry,
  forceRewake = false,
): void {
  clearCloneRolloverTimer(entry);
  entry.pendingAccountRollover = false;
  entry.discardTokenReminder = true;
  const shouldRewake = forceRewake
    || entry.dirty
    || host.store.hasUndeliveredForClone(entry.agentId, entry.handle);
  const epoch = host.clearEpochs.get(entry.agentId) ?? 0;
  host.store.setCloneExternalSessionId(entry.agentId, entry.handle, null);
  clearCloneTokenCounter(host.eventHost, entry.agentId, entry.handle);
  void host.eventHost.hibernateEntry(entry).then(() => {
    if (!shouldRewake) return;
    if (
      !host.isClosing()
      && (host.clearEpochs.get(entry.agentId) ?? 0) === epoch
      && host.store.getClone(entry.agentId, entry.handle)
      && host.resolveMainAgent(entry.agentId)
    ) {
      host.wakeClone(entry.agentId, entry.handle);
      return;
    }
    const key = host.entryKey(entry.agentId, entry.handle);
    if (host.eventHost.rateLimitRecovery?.get(key)?.phase === "pending_prompt") {
      host.eventHost.rateLimitRecovery.delete(key);
    }
  });
}

function forceCloneAccountRollover(
  host: CloneLifecycleHost,
  entry: ActiveCloneEntry,
  startEpoch: number,
): void {
  clearCloneRolloverTimer(entry);
  if (
    host.isClosing()
    || entry.stopping
    || !entry.pendingAccountRollover
    || host.entries.get(host.entryKey(entry.agentId, entry.handle)) !== entry
    || (host.clearEpochs.get(entry.agentId) ?? 0) !== startEpoch
  ) {
    return;
  }
  if (!host.store.getClone(entry.agentId, entry.handle) || !host.resolveMainAgent(entry.agentId)) {
    entry.pendingAccountRollover = false;
    return;
  }
  if (isCloneOnActiveAccount(host, entry)) {
    cancelCloneRolloverOnActiveAccount(host, entry);
    return;
  }
  const hadActiveWork = isCloneEntryWorking(entry);
  const hasQueued = host.store.hasUndeliveredForClone(entry.agentId, entry.handle);
  let recover = consumeCloneRateLimitRecovery(host.eventHost, entry.agentId, entry.handle);
  const recoveryKey = host.entryKey(entry.agentId, entry.handle);
  if (host.eventHost.rateLimitRecovery?.get(recoveryKey)?.phase === "attempted") {
    host.eventHost.rateLimitRecovery.delete(recoveryKey);
  } else if (hadActiveWork && !hasQueued && !recover) {
    recover = armCloneRecovery(host.eventHost, entry, "pending_prompt", "account_switch");
  }
  hibernateEntryForRollover(host, entry, recover);
}

function scheduleBusyCloneAccountRollover(
  host: CloneLifecycleHost,
  entry: ActiveCloneEntry,
  options?: RolloverBackendSessionsOptions,
): void {
  if (host.isClosing() || entry.stopping) return;
  const baseGraceMs = host.accountRolloverGraceMs ?? ACCOUNT_ROLLOVER_GRACE_MS;
  const defaultDelay = options?.immediate
    ? Math.min(baseGraceMs, ACCOUNT_ROLLOVER_IMMEDIATE_GRACE_MS)
    : baseGraceMs;
  const delayMs = Math.max(0, options?.graceMs ?? defaultDelay);
  const newDeadlineAt = Date.now() + delayMs;
  const shouldArmTimer = !entry.rolloverTimer
    || entry.rolloverDeadlineAt == null
    || newDeadlineAt < entry.rolloverDeadlineAt;
  if (shouldArmTimer) {
    clearCloneRolloverTimer(entry);
    const startEpoch = host.clearEpochs.get(entry.agentId) ?? 0;
    const timer = setTimeout(() => {
      forceCloneAccountRollover(host, entry, startEpoch);
    }, clampTimeoutMs(delayMs));
    timer.unref?.();
    entry.rolloverTimer = timer;
    entry.rolloverDeadlineAt = newDeadlineAt;
  }
  if (options?.immediate && typeof entry.session.interrupt === "function") {
    try {
      void Promise.resolve(entry.session.interrupt("account_switch")).catch(() => {});
    } catch {}
  }
}

export function rolloverIdleCloneSessions(
  host: CloneLifecycleHost,
  backends: readonly BuiltinBackendId[],
  options?: RolloverBackendSessionsOptions,
): CloneRolloverResult {
  if (host.isClosing() || backends.length === 0) return { rolledOver: 0, deferred: 0, recovered: 0 };
  const targets = new Set<string>(backends);
  let rolledOver = 0;
  let deferred = 0;
  let recovered = 0;
  for (const entry of [...host.entries.values()]) {
    const bid = entry.backendId ?? undefined;
    if (entry.stopping || !usesManagedAccountPool(bid, targets, null, entry.hasCustomEndpoint)) continue;
    if (isCloneOnActiveAccount(host, entry)) {
      cancelCloneRolloverOnActiveAccount(host, entry);
      continue;
    }
    if (entry.steeringInFlight || isCloneEntryWorking(entry)) {
      entry.pendingAccountRollover = true;
      deferred += 1;
      scheduleBusyCloneAccountRollover(host, entry, options);
      continue;
    }
    const recover = consumeCloneRateLimitRecovery(host.eventHost, entry.agentId, entry.handle);
    if (recover) recovered += 1;
    hibernateEntryForRollover(host, entry, recover);
    rolledOver += 1;
  }
  const now = Date.now();
  for (const [key, rec] of [...(host.eventHost.rateLimitRecovery?.entries() ?? [])]) {
    if (rec.phase !== "pending_switch" || host.entries.has(key)) continue;
    const clone = host.store.getClone(rec.agentId, rec.handle);
    const main = clone ? host.resolveMainAgent(rec.agentId) : null;
    const expiryAt = clone ? computeCloneExpiryAt(clone, host.inactivityDeleteMs, host.maxLifetimeMs) : null;
    if (!clone || !main || (expiryAt !== null && now >= expiryAt)) {
      host.eventHost.rateLimitRecovery?.delete(key);
      continue;
    }
    const { backendId, hasCustomEndpoint } = resolveCloneEffectiveBackend(clone, main);
    const effectiveBackendId = backendId ?? rec.backendId;
    if (effectiveBackendId !== rec.backendId || hasCustomEndpoint !== Boolean(rec.hasCustomEndpoint)) {
      host.eventHost.rateLimitRecovery?.delete(key);
      continue;
    }
    if (!usesManagedAccountPool(effectiveBackendId, targets, null, hasCustomEndpoint)) continue;
    rec.phase = "pending_prompt";
    host.store.setCloneExternalSessionId(rec.agentId, rec.handle, null);
    clearCloneTokenCounter(host.eventHost, rec.agentId, rec.handle);
    host.wakeClone(rec.agentId, rec.handle);
    recovered += 1;
  }
  return { rolledOver, deferred, recovered };
}

export function handleCloneIdleRollover(host: CloneLifecycleHost, entry: ActiveCloneEntry): boolean {
  if (!entry.pendingAccountRollover) return false;
  if (isCloneOnActiveAccount(host, entry)) {
    cancelCloneRolloverOnActiveAccount(host, entry);
    return isCloneEntryWorking(entry);
  }
  const recover = consumeCloneRateLimitRecovery(host.eventHost, entry.agentId, entry.handle);
  hibernateEntryForRollover(host, entry, recover);
  return true;
}
