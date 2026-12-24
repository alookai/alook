import * as fs from "node:fs";
import type { BuiltinBackendId } from "@alook/agent-driver";
import { computeCloneExpiryAt } from "./clone-snapshots.js";
import type { CredentialBroker, VoucherRegistration } from "../credentials/credential-broker.js";
import { buildCloneSystemPrompt } from "./prompt.js";
import {
  armEntryIdleTimer,
  clearEntryTimers,
  handleCloneSessionEvent,
  rollbackPendingCloudWake,
  type ActiveCloneEntry,
  type CloneEventHost,
} from "./runtime-events.js";
import { LocalClonesError, normalizeHandle, type LocalCloneRecord, type LocalClonesStore } from "./store.js";
import {
  cleanupCloneWorkspace,
  cloneAgentWorkspaceDir,
  cloneWorkspaceDir,
  isResetRequiredError,
  prepareCloneWorkspace,
  type CloneActivityChangeEvent,
  type CloneManagedSession,
} from "./workspace.js";
import type { MainAgentCloneContext, OpenCloneSessionInput } from "./runtime.js";

const MAX_TIMEOUT_MS = 2_147_483_647;

export interface InFlightCloneStart {
  readonly pinned: boolean;
  cancelled: boolean;
  pendingWake: boolean;
  rewakeAfterCancel: boolean;
  done: Promise<void>;
}

export interface CloneLifecycleHost {
  readonly store: LocalClonesStore;
  readonly broker: CredentialBroker;
  readonly workspaceRootDir: string;
  readonly entries: Map<string, ActiveCloneEntry>;
  readonly inFlightStarts: Map<string, InFlightCloneStart>;
  readonly inFlightHibernations: Map<string, Promise<void>>;
  readonly inFlightStops: Map<string, Set<Promise<void>>>;
  readonly gcTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly clearEpochs: Map<string, number>;
  readonly inactivityDeleteMs: number;
  readonly maxLifetimeMs: number;
  readonly eventHost: CloneEventHost;
  isClosing: () => boolean;
  entryKey: (agentId: string, handle: string) => string;
  resolveMainAgent: (agentId: string) => MainAgentCloneContext | null;
  openSession: (input: OpenCloneSessionInput) => Promise<CloneManagedSession>;
  activeAccountIdFor?: (backendId: BuiltinBackendId) => string | null;
  onCloneActivityChange?: (clone: CloneActivityChangeEvent, working: boolean) => void;
  onClonesChanged?: (agentId: string) => void;
  onError?: (agentId: string, cloneHandle: string, error: unknown) => void;
  clearGcTimer: (key: string) => void;
  wakeMainBot: (agentId: string, mainHandle: string) => void;
  postCloneNoticeAndWake: (agentId: string, handle: string, mainHandle: string, reasonText: string) => Promise<void>;
  wakeClone: (agentId: string, cloneHandle: string) => void;
  clearCloneWake?: (agentId: string, handle: string, channelId?: string) => void;
  softDeleteClone: (agentId: string, handleRaw: string) => Promise<unknown>;
  hardDeleteClone: (agentId: string, handleRaw: string) => Promise<{ deleted: true; handle: string }>;
  purgeExpiredDeletedClones?: (now: number, agentId: string) => string[];
  cleanupPurgedAgentClones?: (agentId: string, handles: readonly string[], hasRemainingClones: boolean) => void;
}

export async function launchCloneSession(
  host: CloneLifecycleHost,
  params: {
    agentId: string;
    record: LocalCloneRecord;
    isCreate: boolean;
    initialPendingWake: boolean;
  },
): Promise<void> {
  const { agentId, isCreate, initialPendingWake } = params;
  let record = params.record;
  const key = host.entryKey(agentId, record.handle);
  host.clearGcTimer(key);
  const startEpoch = host.clearEpochs.get(agentId) ?? 0;
  let voucher: VoucherRegistration | null = null;
  let ephemeralWorkDir: string | null = null;

  let resolveDone!: () => void;
  const inFlight: InFlightCloneStart = {
    pinned: Boolean(record.override),
    cancelled: false,
    pendingWake: initialPendingWake,
    rewakeAfterCancel: false,
    done: new Promise<void>((r) => { resolveDone = r; }),
  };
  host.inFlightStarts.set(key, inFlight);

  try {
    if (!isCreate) {
      while (host.inFlightHibernations.has(key)) {
        await host.inFlightHibernations.get(key)!.catch(() => {});
      }
      if (inFlight.cancelled || host.isClosing() || (host.clearEpochs.get(agentId) ?? 0) !== startEpoch) return;
      const latestRecord = host.store.getClone(agentId, record.handle);
      if (!latestRecord) return;
      record = latestRecord;
    }

    const main = host.resolveMainAgent(agentId);
    if (!main) {
      if (isCreate) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
      return;
    }

    const standingPrompt = buildCloneSystemPrompt({
      cloneHandle: record.handle,
      parentHandle: main.handle,
      purpose: record.purpose,
      ...(record.ownerDmRef ? { ownerDmRef: record.ownerDmRef } : {}),
      hostConfig: {
        ...main.hostConfig,
        agentHandle: `@${record.handle}`,
      },
    });

    const effectiveBackendId = record.override?.backendId ?? main.backendId;
    let resumeSessionId = !isCreate ? record.externalSessionId : undefined;
    if (resumeSessionId && effectiveBackendId && record.backendId !== effectiveBackendId) {
      host.store.setCloneExternalSessionId(agentId, record.handle, null);
      record = host.store.getClone(agentId, record.handle)
        ?? { ...record, externalSessionId: undefined, backendId: undefined };
      resumeSessionId = undefined;
    }

    let session!: CloneManagedSession;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      voucher = host.broker.mintClone(
        agentId,
        record.handle,
        main.runnerKey ?? "",
        {
          ...(main.capabilities ? { allowedCapabilities: main.capabilities } : {}),
          ...(record.ownerDmChannelId ? { ownerDmChannelId: record.ownerDmChannelId } : {}),
          ...(record.ownerDmRef ? { ownerDmRef: record.ownerDmRef } : {}),
          ...(record.origin ? { origin: record.origin } : {}),
        },
      );
      ephemeralWorkDir = prepareCloneWorkspace(
        host.workspaceRootDir,
        agentId,
        record.handle,
        main.workingDirectory,
      );
      try {
        session = await host.openSession({
          agentId,
          clone: record,
          voucher,
          parentHandle: main.handle,
          workingDirectory: ephemeralWorkDir,
          standingPrompt,
          ...(resumeSessionId ? { resumeSessionId } : {}),
        });
        break;
      } catch (openErr) {
        if (voucher) { host.broker.revoke(voucher.voucher); voucher = null; }
        if (isCreate && !(inFlight.cancelled && host.store.hasAnyPersistedClone(agentId, record.handle))) {
          cleanupCloneWorkspace(ephemeralWorkDir);
        }
        ephemeralWorkDir = null;
        if (
          !isCreate
          && attempt === 0
          && resumeSessionId
          && !inFlight.cancelled
          && !host.isClosing()
          && (host.clearEpochs.get(agentId) ?? 0) === startEpoch
          && isResetRequiredError(openErr)
        ) {
          host.store.setCloneExternalSessionId(agentId, record.handle, null);
          record = host.store.getClone(agentId, record.handle)
            ?? { ...record, externalSessionId: undefined, backendId: undefined };
          resumeSessionId = undefined;
          continue;
        }
        throw openErr;
      }
    }

    if (
      inFlight.cancelled
      || host.isClosing()
      || (host.clearEpochs.get(agentId) ?? 0) !== startEpoch
      || !host.store.getClone(agentId, record.handle)
    ) {
      await session.close().catch(() => {});
      if (isCreate) {
        throw new LocalClonesError(409, "clone_cancelled", `local clone ${record.handle} was cancelled`);
      }
      if (voucher) { host.broker.revoke(voucher.voucher); voucher = null; }
      if (!host.isClosing() && !host.store.hasAnyPersistedClone(agentId, record.handle)) {
        cleanupCloneWorkspace(ephemeralWorkDir);
      }
      ephemeralWorkDir = null;
      return;
    }

    const entry: ActiveCloneEntry = {
      agentId,
      handle: record.handle,
      pinned: Boolean(record.override),
      voucher: voucher!.voucher,
      session,
      backendId: session.backendId ?? null,
      accountId: session.backendId ? (host.activeAccountIdFor?.(session.backendId) ?? null) : null,
      configuredModel: session.configuredModel ?? null,
      observedModel: null,
      ephemeralWorkDir: ephemeralWorkDir!,
      resumedFromSessionId: resumeSessionId ?? null,
      sessionEstablished: false,
      unsubscribe: () => {},
      busy: false,
      steeringInFlight: false,
      steerReturnedWhileInFlight: false,
      committedSteerReverts: [],
      workingReported: false,
      workingSince: null,
      turnStartedForCurrentSend: false,
      dirty: false,
      stopping: false,
      flushGen: 0,
      consecutiveSendFailures: 0,
      retryTimer: null,
      idleTimer: null,
      stuckTurnTimer: null,
      pendingCommit: null,
      pendingCloudWake: null,
      pendingSteerCloudWake: null,
    };
    host.entries.set(key, entry);
    if (host.inFlightStarts.get(key) === inFlight) host.inFlightStarts.delete(key);
    entry.unsubscribe = session.onEvent((event) => handleCloneSessionEvent(host.eventHost, entry, event));
    armEntryIdleTimer(host.eventHost, entry);

    if (inFlight.pendingWake) {
      host.wakeClone(agentId, record.handle);
    } else {
      armCloneGcTimer(host, agentId, record.handle);
    }
  } catch (err) {
    if (voucher && host.entries.get(key)?.voucher === voucher.voucher) host.entries.delete(key);
    if (voucher) host.broker.revoke(voucher.voucher);
    if (isCreate) {
      if (!(inFlight.cancelled && host.store.hasAnyPersistedClone(agentId, record.handle))) {
        host.store.deleteClone(agentId, record.handle);
        cleanupCloneWorkspace(ephemeralWorkDir);
      }
      throw err;
    }
    if (!host.isClosing() && !host.store.hasAnyPersistedClone(agentId, record.handle)) {
      cleanupCloneWorkspace(ephemeralWorkDir);
    }
    host.onError?.(agentId, record.handle, err);
    if (
      !inFlight.cancelled
      && !host.isClosing()
      && (host.clearEpochs.get(agentId) ?? 0) === startEpoch
      && host.store.getClone(agentId, record.handle)
    ) {
      const main = host.resolveMainAgent(agentId);
      if (main) {
        const msg = err instanceof Error ? err.message : String(err);
        await host.postCloneNoticeAndWake(
          agentId,
          record.handle,
          main.handle,
          `Local clone @${record.handle} failed to resume (${msg}).`,
        );
      }
    }
  } finally {
    if (host.inFlightStarts.get(key) === inFlight) host.inFlightStarts.delete(key);
    resolveDone();
    const shouldRewake = inFlight.rewakeAfterCancel
      && !host.isClosing()
      && !host.entries.has(key)
      && !host.inFlightStarts.has(key)
      && Boolean(host.store.getClone(agentId, record.handle));
    if (shouldRewake) {
      host.wakeClone(agentId, record.handle);
    } else if (
      !host.isClosing()
      && !host.entries.has(key)
      && !host.inFlightStarts.has(key)
      && !host.inFlightHibernations.has(key)
      && host.store.getClone(agentId, record.handle)
    ) {
      armCloneGcTimer(host, agentId, record.handle);
    }
  }
}

export function teardownCloneEntry(
  host: CloneLifecycleHost,
  entry: ActiveCloneEntry,
  opts: { mode: "hibernate" | "soft_delete" | "hard_delete" },
): Promise<void> {
  const key = host.entryKey(entry.agentId, entry.handle);
  const wasReportedWorking = entry.workingReported;
  const isHardDelete = opts.mode === "hard_delete";
  const isHibernate = opts.mode === "hibernate";
  entry.stopping = true;
  entry.busy = false;
  entry.steeringInFlight = false;
  entry.steerReturnedWhileInFlight = false;
  entry.committedSteerReverts.length = 0;
  entry.workingReported = false;
  entry.workingSince = null;
  entry.flushGen += 1;
  entry.pendingCommit = null;
  if (isHibernate) {
    rollbackPendingCloudWake(host.eventHost, entry, { includeSteer: true });
  } else {
    entry.pendingCloudWake = null;
    entry.pendingSteerCloudWake = null;
  }
  clearEntryTimers(entry);
  if (host.entries.get(key) === entry) host.entries.delete(key);
  if (isHardDelete) {
    host.store.deleteClone(entry.agentId, entry.handle);
    host.broker.revokeClone(entry.agentId, entry.handle);
  } else if (opts.mode === "soft_delete") {
    host.broker.revokeClone(entry.agentId, entry.handle);
  } else {
    host.store.setCloneStatus(entry.agentId, entry.handle, "idle");
    host.broker.revoke(entry.voucher);
  }
  if (wasReportedWorking) {
    host.onCloneActivityChange?.(
      {
        agentId: entry.agentId,
        cloneHandle: entry.handle,
        cloneKey: `clone:${entry.agentId}:${entry.handle}`,
        ...(entry.backendId ? { backendId: entry.backendId } : {}),
      },
      false,
    );
  } else if (isHibernate && !host.isClosing()) {
    host.onClonesChanged?.(entry.agentId);
  }
  const stopPromise: Promise<void> = Promise.resolve().then(async () => {
    try {
      await entry.session.close();
    } catch {
      // ignore close errors
    } finally {
      try { entry.unsubscribe(); } catch { /* ignore */ }
      if (isHardDelete) {
        const live = host.entries.get(key);
        if (
          (!live || live === entry)
          && !host.inFlightStarts.has(key)
          && !host.store.hasAnyPersistedClone(entry.agentId, entry.handle)
        ) {
          cleanupCloneWorkspace(entry.ephemeralWorkDir);
        }
      } else if (host.inFlightHibernations.get(key) === stopPromise) {
        host.inFlightHibernations.delete(key);
        if (!host.isClosing()) armCloneGcTimer(host, entry.agentId, entry.handle);
      }
      const set = host.inFlightStops.get(entry.agentId);
      if (set) {
        set.delete(stopPromise);
        if (set.size === 0) host.inFlightStops.delete(entry.agentId);
      }
    }
  });
  if (!isHardDelete) {
    host.inFlightHibernations.set(key, stopPromise);
  }
  let agentStops = host.inFlightStops.get(entry.agentId);
  if (!agentStops) {
    agentStops = new Set();
    host.inFlightStops.set(entry.agentId, agentStops);
  }
  agentStops.add(stopPromise);
  return stopPromise;
}

export function armCloneGcTimer(host: CloneLifecycleHost, agentId: string, handle: string): void {
  if (host.isClosing()) return;
  const key = host.entryKey(agentId, handle);
  host.clearGcTimer(key);
  const entry = host.entries.get(key);
  if (entry?.busy || host.inFlightStarts.has(key) || host.inFlightHibernations.has(key)) return;
  const current = host.store.getClone(agentId, handle);
  if (!current) return;
  const expiryAt = computeCloneExpiryAt(current, host.inactivityDeleteMs, host.maxLifetimeMs);
  if (expiryAt === null) return;
  const delayMs = Math.max(0, expiryAt - Date.now());
  const safeDelayMs = Math.min(delayMs, MAX_TIMEOUT_MS);
  const timer = setTimeout(() => {
    host.gcTimers.delete(key);
    const live = host.entries.get(key);
    if (host.isClosing() || live?.busy || host.inFlightStarts.has(key) || host.inFlightHibernations.has(key)) {
      return;
    }
    const latest = host.store.getClone(agentId, handle);
    if (!latest) return;
    const latestExpiry = computeCloneExpiryAt(latest, host.inactivityDeleteMs, host.maxLifetimeMs);
    if (latestExpiry === null) return;
    if (latestExpiry - Date.now() > 0) {
      armCloneGcTimer(host, agentId, latest.handle);
      return;
    }
    if (latest.ownerDmChannelId) {
      void host.softDeleteClone(agentId, latest.handle).catch(() => {});
    } else {
      void host.hardDeleteClone(agentId, latest.handle).catch(() => {});
    }
  }, safeDelayMs);
  timer.unref?.();
  host.gcTimers.set(key, timer);
}

export function expireInactiveAgentClones(host: CloneLifecycleHost, agentId: string): void {
  if (host.isClosing() || (host.inactivityDeleteMs <= 0 && host.maxLifetimeMs <= 0)) return;
  const clones = host.store.listClones(agentId);
  if (clones.length === 0) return;
  const now = Date.now();
  let expiredAny = false;
  for (const clone of clones) {
    const key = host.entryKey(agentId, clone.handle);
    const entry = host.entries.get(key);
    if (entry?.busy || host.inFlightStarts.has(key) || host.inFlightHibernations.has(key)) continue;
    const expiryAt = computeCloneExpiryAt(clone, host.inactivityDeleteMs, host.maxLifetimeMs);
    if (expiryAt === null || now < expiryAt) continue;
    host.clearGcTimer(key);
    if (clone.ownerDmChannelId) {
      if (entry) {
        void host.softDeleteClone(agentId, clone.handle).catch(() => {});
      } else {
        host.clearCloneWake?.(agentId, clone.handle, clone.ownerDmChannelId);
        host.store.softDeleteClone(agentId, clone.handle, now);
        host.broker.revokeClone(agentId, clone.handle);
      }
    } else if (entry) {
      void host.hardDeleteClone(agentId, clone.handle).catch(() => {});
    } else {
      host.store.deleteClone(agentId, clone.handle);
      host.broker.revokeClone(agentId, clone.handle);
      cleanupCloneWorkspace(cloneWorkspaceDir(host.workspaceRootDir, agentId, clone.handle));
    }
    expiredAny = true;
  }
  if (expiredAny) {
    if (host.store.listPreservedCloneHandles(agentId).length === 0) {
      try { fs.rmdirSync(cloneAgentWorkspaceDir(host.workspaceRootDir, agentId)); } catch { /* ignore */ }
    }
    host.onClonesChanged?.(agentId);
  }
}

export async function removeCloneInHost(
  host: CloneLifecycleHost,
  agentId: string,
  handleRaw: string,
  mode: "soft_delete" | "hard_delete",
): Promise<{ handle: string; deletedAtMs: number }> {
  const clean = normalizeHandle(handleRaw);
  if (!clean) throw new LocalClonesError(400, "invalid_handle", "clone handle is required");
  const now = Date.now();
  const isSoft = mode === "soft_delete";
  if (isSoft) host.purgeExpiredDeletedClones?.(now, agentId);
  const key = host.entryKey(agentId, clean);
  host.clearGcTimer(key);
  const releaseHandle = host.store.reserveHandle(agentId, clean);
  try {
    // Synchronously claim removal in the store BEFORE any `await` so concurrent
    // wakeClone / sendMessage / duplicate deleteClone calls never respawn or double-delete.
    const existing = isSoft
      ? host.store.softDeleteClone(
          agentId,
          clean,
          now,
          (evicted) => host.cleanupPurgedAgentClones?.(agentId, evicted, true),
        )
      : host.store.deleteClone(agentId, clean);
    host.clearGcTimer(key);
    const inFlight = host.inFlightStarts.get(key);
    const cancelledInFlight = Boolean(inFlight && !inFlight.cancelled);
    if (inFlight) {
      inFlight.cancelled = true;
      inFlight.rewakeAfterCancel = false;
    }
    const entry = host.entries.get(key);
    const wasReportedWorking = Boolean(entry?.workingReported);
    const stop = (e: ActiveCloneEntry) =>
      teardownCloneEntry(host, e, { mode: isSoft ? "soft_delete" : "hard_delete" });
    const entryStop = entry ? stop(entry) : null;
    const pendingHibernation = host.inFlightHibernations.get(key);

    if (!existing && !entry && !cancelledInFlight) {
      if (isSoft && host.store.getDeletedClone(agentId, clean)) {
        throw new LocalClonesError(
          404,
          "clone_not_found",
          `local clone ${clean} is already soft-deleted (use \`alook clone recover\` to restore)`,
        );
      }
      throw new LocalClonesError(404, "clone_not_found", `local clone ${clean} not found`);
    }

    if (inFlight) await inFlight.done.catch(() => {});
    if (entryStop) await entryStop.catch(() => {});
    const hibernationToAwait = pendingHibernation ?? host.inFlightHibernations.get(key);
    if (hibernationToAwait) await hibernationToAwait.catch(() => {});
    const resolvedHandle = existing?.handle ?? entry?.handle ?? clean;
    const lateEntry = host.entries.get(key);
    if (lateEntry && !host.store.getClone(agentId, resolvedHandle)) {
      await stop(lateEntry).catch(() => {});
    }
    const stillPersisted = isSoft
      ? Boolean(host.store.getClone(agentId, resolvedHandle))
      : host.store.hasAnyPersistedClone(agentId, resolvedHandle);
    if (!stillPersisted && !host.entries.has(key) && !host.inFlightStarts.has(key)) {
      host.broker.revokeClone(agentId, resolvedHandle);
      if (resolvedHandle.toLowerCase() !== clean.toLowerCase()) {
        host.broker.revokeClone(agentId, clean);
      }
      if (!isSoft) {
        cleanupCloneWorkspace(cloneWorkspaceDir(host.workspaceRootDir, agentId, resolvedHandle));
        if (host.store.listPreservedCloneHandles(agentId).length === 0) {
          try { fs.rmdirSync(cloneAgentWorkspaceDir(host.workspaceRootDir, agentId)); } catch { /* ignore */ }
        }
      }
    }
    if (!wasReportedWorking) {
      host.onClonesChanged?.(agentId);
    }
    return { handle: resolvedHandle, deletedAtMs: existing?.deletedAt ?? now };
  } finally {
    releaseHandle();
  }
}
