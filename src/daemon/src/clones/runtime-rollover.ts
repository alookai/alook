import type { BuiltinBackendId } from "@alook/agent-driver";
import {
  isSessionAccountMismatch,
  scheduleRolloverTimer,
  tryActiveAccountId,
  tryActiveSessionScope,
  usesManagedAccountPool,
} from "../accounts/account-env.js";
import {
  ACCOUNT_ROLLOVER_GRACE_MS,
  type RolloverBackendSessionsOptions,
} from "../manager/manager-trace-types.js";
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
  const hasCustom = Boolean(entry.hasCustomEndpoint);
  const currentAccountId = tryActiveAccountId(host.activeAccountIdFor, entry.backendId, hasCustom);
  if (currentAccountId === undefined) return false;
  const scopeRes = tryActiveSessionScope(host.activeSessionScopeFor, entry.backendId, {
    hasCustomEndpoint: hasCustom,
    ...(entry.userEnv ? { userEnv: entry.userEnv } : {}),
  });
  const currentScope = scopeRes.ok ? scopeRes.scope : entry.sessionScope;
  return !isSessionAccountMismatch(entry, "live", currentAccountId, currentScope);
}

function cancelCloneRolloverOnActiveAccount(host: CloneLifecycleHost, entry: ActiveCloneEntry): void {
  entry.pendingAccountRollover = false;
  clearCloneRolloverTimer(entry);
  const key = host.entryKey(entry.agentId, entry.handle);
  const rec = host.eventHost.rateLimitRecovery?.get(key);
  const hasInterruptedSwitch = rec?.reason === "account_switch" && rec.phase !== "attempted";
  if (hasInterruptedSwitch) {
    rec.phase = "pending_prompt";
    if (entry.steeringInFlight) entry.dirty = true;
  }
  if (
    !entry.busy
    && !entry.steeringInFlight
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
): Promise<void> {
  clearCloneRolloverTimer(entry);
  entry.pendingAccountRollover = false;
  entry.discardTokenReminder = true;
  const shouldRewake = forceRewake
    || entry.dirty
    || host.store.hasUndeliveredForClone(entry.agentId, entry.handle);
  const epoch = host.clearEpochs.get(entry.agentId) ?? 0;
  host.store.setCloneExternalSessionId(entry.agentId, entry.handle, null);
  clearCloneTokenCounter(host.eventHost, entry.agentId, entry.handle);
  return host.eventHost.hibernateEntry(entry).then(() => {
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
  ) return;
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
  } else if (hadActiveWork && !hasQueued && !recover && host.resolveMainAgent(entry.agentId)) {
    recover = armCloneRecovery(host.eventHost, entry, "pending_prompt", "account_switch");
  }
  void hibernateEntryForRollover(host, entry, recover);
}

export async function rolloverIdleCloneSessions(
  host: CloneLifecycleHost,
  backends: readonly BuiltinBackendId[],
  options?: RolloverBackendSessionsOptions,
): Promise<CloneRolloverResult> {
  if (host.isClosing() || backends.length === 0) return { rolledOver: 0, deferred: 0, recovered: 0 };
  const targets = new Set<string>(backends);
  const hibernations: Promise<void>[] = [];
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
      const startEpoch = host.clearEpochs.get(entry.agentId) ?? 0;
      entry.rolloverSlot = scheduleRolloverTimer({
        existing: entry.rolloverSlot,
        baseGraceMs: host.accountRolloverGraceMs ?? ACCOUNT_ROLLOVER_GRACE_MS,
        nowMs: Date.now(),
        options,
        onTimeout: () => forceCloneAccountRollover(host, entry, startEpoch),
        onInterrupt: typeof entry.session.interrupt === "function"
          ? () => entry.session.interrupt!("account_switch")
          : undefined,
      });
      continue;
    }
    const recover = consumeCloneRateLimitRecovery(host.eventHost, entry.agentId, entry.handle);
    if (recover) recovered += 1;
    hibernations.push(hibernateEntryForRollover(host, entry, recover));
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
  if (hibernations.length > 0) await Promise.allSettled(hibernations);
  return { rolledOver, deferred, recovered };
}

export function handleCloneIdleRollover(host: CloneLifecycleHost, entry: ActiveCloneEntry): boolean {
  if (!entry.pendingAccountRollover) return false;
  if (isCloneOnActiveAccount(host, entry)) {
    cancelCloneRolloverOnActiveAccount(host, entry);
    return isCloneEntryWorking(entry);
  }
  const recover = consumeCloneRateLimitRecovery(host.eventHost, entry.agentId, entry.handle);
  void hibernateEntryForRollover(host, entry, recover);
  return true;
}
