import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BuiltinBackendId } from "@alook/agent-driver";
import type { HostAgentCloneSnapshot } from "@alook/shared";
import {
  buildSortedCloneSnapshots,
  clearTimerMapByPrefix,
  computeCloneExpiryAt,
  selectActiveCloneBackendId,
  selectActiveCloneModel,
} from "./clone-snapshots.js";
import { TokenMilestoneCounter, type MemoryTokenTelemetryEvent } from "../memory/size-reminder.js";
import type { CredentialBroker } from "../credentials/credential-broker.js";
import type { AgentMsg } from "../manager/manager-policy.js";
import type { RolloverBackendSessionsOptions } from "../manager/manager-trace-types.js";
import {
  LOCAL_CLONES_REF,
  type AgentAttachmentRef,
  type ChannelMemberResult,
  type Message,
  type Page,
  type SendResponse,
} from "../server/contract.js";
import type { ActiveSessionScopeForFn } from "../accounts/account-env.js";
import { formatLocalUnreadPrompt } from "../manager/unread-delivery.js";
import {
  canSteerEntry,
  cloneEntryKey as entryKey,
  flushCloneEntry,
  isCloneEntryWorking,
  type ActiveCloneEntry,
  type CloneEventHost,
  type CloneRateLimitRecoveryState,
} from "./runtime-events.js";
import {
  armCloneGcTimer,
  createOwnerDmThread,
  deleteSinglePendingOwnerDmInHost,
  drainAllPendingOwnerDmDeletesInHost,
  drainPendingOwnerDmDeletesInHost,
  expireInactiveAgentClones,
  launchCloneSession,
  recoverCloneInHost,
  syncOwnerDmThreadTitleInHost,
  teardownCloneEntry,
  wakeOrCreateSidechatCloneInHost,
  wipeAgentInHost,
  type CloneLifecycleHost,
  type InFlightCloneStart,
  type MainAgentCloneContext,
  type OpenCloneSessionInput,
  type OwnerDmHttpOptions,
} from "./runtime-lifecycle.js";
import {
  handleCloneIdleRollover,
  rolloverIdleCloneSessions,
  type CloneRolloverResult,
} from "./runtime-rollover.js";
import {
  assertBackendAvailable,
  validateCloneOverride,
  type CloneMachineRuntimeReader,
  type CreateCloneOptions,
} from "./clone-validation.js";
import { DEFAULT_SOFT_DELETE_GC_INTERVAL_MS, type SoftDeletedCloneInfo } from "./soft-delete.js";
import {
  LocalClonesError,
  LocalClonesStore,
  normalizeHandle,
  type LocalCloneRecord,
  type LocalCloneStatus,
  type LocalClonesStoreOptions,
} from "./store.js";
import {
  adaptDaemonSessionForClone,
  buildBotHostConfig,
  cleanupCloneWorkspace,
  cloneAgentWorkspaceDir,
  cloneWorkspaceDir,
  pruneOrphanCloneWorkspaces,
  type CloneActivityChangeEvent,
  type CloneManagedSession,
  type CloneProviderQuotaEvent,
  type CloneSessionEvent,
  type CloneTokenUsageEvent,
  type CloneTurnEndedEvent,
} from "./workspace.js";

export {
  adaptDaemonSessionForClone,
  buildBotHostConfig,
  type CloneActivityChangeEvent,
  type CloneManagedSession,
  type CloneProviderQuotaEvent,
  type CloneSessionEvent,
  type CloneTokenUsageEvent,
  type CloneTurnEndedEvent,
  type CloneMachineRuntimeReader,
  type CreateCloneOptions,
  type MainAgentCloneContext,
  type OpenCloneSessionInput,
};

export interface ActiveCloneInfo {
  handle: string;
  purpose: string;
  status: LocalCloneStatus;
  backend: string | null;
  model: string | null;
  createdAt: string;
  ownerDmRef?: string;
}

interface MainWakeBatchMeta { channel: string; messages: Message[]; hasMore: boolean; ackBeaconId: string | null }

export interface LocalCloneRuntimeOptions {
  stateDir: string;
  broker: CredentialBroker;
  machineService?: CloneMachineRuntimeReader;
  storeOptions?: LocalClonesStoreOptions;
  resolveMainAgent: (agentId: string) => MainAgentCloneContext | null;
  openSession: (input: OpenCloneSessionInput) => Promise<CloneManagedSession>;
  deliverToMain: (agentId: string, message: AgentMsg, batchMeta?: MainWakeBatchMeta) => boolean | void | Promise<boolean | void>;
  onCloneActivityChange?: (clone: CloneActivityChangeEvent, working: boolean) => void;
  onClonesChanged?: (agentId: string) => void;
  onCloneTokenUsage?: (info: CloneTokenUsageEvent) => void;
  onCloneProviderQuota?: (info: CloneProviderQuotaEvent) => void;
  onCloneTurnEnded?: (info: CloneTurnEndedEvent) => void;
  onMemoryTokenTelemetry?: (event: MemoryTokenTelemetryEvent) => void;
  onOpTelemetry?: CloneEventHost["onOpTelemetry"];
  activeAccountIdFor?: (backendId: BuiltinBackendId, options?: { hasCustomEndpoint?: boolean }) => string | null;
  activeSessionScopeFor?: ActiveSessionScopeForFn;
  onRuntimeSpawnFailed?: (runtimeId: string, reason: string) => void;
  onRuntimeSessionEstablished?: (runtimeId: string) => void;
  onRuntimeError?: CloneEventHost["onRuntimeError"];
  onError?: (agentId: string, cloneHandle: string, error: unknown) => void;
  sendRetryBaseMs?: number;
  maxConsecutiveSendFailures?: number;
  idleTimeoutMs?: number;
  inactivityDeleteMs?: number;
  maxLifetimeMs?: number;
  stuckTurnTimeoutMs?: number;
  accountRolloverGraceMs?: number;
  softDeleteTtlMs?: number;
  softDeleteGcIntervalMs?: number;
  ownerDmHttp?: OwnerDmHttpOptions;
}

const DEFAULT_SEND_RETRY_BASE_MS = 250;
const DEFAULT_MAX_CONSECUTIVE_SEND_FAILURES = 3;
const DEFAULT_CLONE_IDLE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_CLONE_INACTIVITY_DELETE_MS = 6 * 60 * 60_000;
const DEFAULT_CLONE_MAX_LIFETIME_MS = 72 * 60 * 60_000;
const DEFAULT_CLONE_STUCK_TURN_TIMEOUT_MS = 60 * 60_000;

export class LocalCloneRuntime {
  readonly store: LocalClonesStore;
  private readonly workspaceRootDir: string;
  private readonly entries = new Map<string, ActiveCloneEntry>();
  private readonly tokenCounters = new Map<string, TokenMilestoneCounter>();
  private readonly rateLimitRecovery = new Map<string, CloneRateLimitRecoveryState>();
  private readonly inFlightStarts = new Map<string, InFlightCloneStart>();
  private readonly inFlightHibernations = new Map<string, Promise<void>>();
  private readonly inFlightStops = new Map<string, Set<Promise<void>>>();
  private readonly gcTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private softDeleteGcTimer: ReturnType<typeof setInterval> | null = null;
  private readonly clearEpochs = new Map<string, number>();
  private readonly pendingDmDeleteDrains = new Map<string, Promise<void>>();
  private readonly mainWakeInFlight = new Set<string>();
  private readonly mainWakeDirty = new Map<string, string>();
  private readonly sendRetryBaseMs: number;
  private readonly maxConsecutiveSendFailures: number;
  private readonly idleTimeoutMs: number;
  private readonly inactivityDeleteMs: number;
  private readonly maxLifetimeMs: number;
  private readonly stuckTurnTimeoutMs: number;
  private readonly eventHost: CloneEventHost;
  private readonly lifecycleHost: CloneLifecycleHost;
  private closing = false;

  constructor(private readonly opts: LocalCloneRuntimeOptions) {
    this.workspaceRootDir = path.join(opts.stateDir, "workspaces");
    this.sendRetryBaseMs = opts.sendRetryBaseMs ?? DEFAULT_SEND_RETRY_BASE_MS;
    this.maxConsecutiveSendFailures = opts.maxConsecutiveSendFailures ?? DEFAULT_MAX_CONSECUTIVE_SEND_FAILURES;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_CLONE_IDLE_TIMEOUT_MS;
    this.inactivityDeleteMs = opts.inactivityDeleteMs ?? DEFAULT_CLONE_INACTIVITY_DELETE_MS;
    this.maxLifetimeMs = opts.maxLifetimeMs ?? DEFAULT_CLONE_MAX_LIFETIME_MS;
    this.stuckTurnTimeoutMs = opts.stuckTurnTimeoutMs ?? DEFAULT_CLONE_STUCK_TURN_TIMEOUT_MS;
    // Intentionally 0-boot-IO: preserve per-clone `.alook/` runtime state across restarts
    // and prune orphaned workspace directories lazily when each agent is first loaded.
    this.store = new LocalClonesStore(opts.stateDir, {
      ...opts.storeOptions,
      resolveChannelBase: (agentId) =>
        opts.storeOptions?.resolveChannelBase?.(agentId)
        ?? LOCAL_CLONES_REF,
      ...(opts.softDeleteTtlMs !== undefined ? { softDeleteTtlMs: opts.softDeleteTtlMs } : {}),
      onAgentLoaded: (agentId) => {
        expireInactiveAgentClones(this.lifecycleHost, agentId);
        const surviving = this.store.listClones(agentId);
        const survivingHandles = surviving.map((c) => c.handle);
        const preservedHandles = this.store.listPreservedCloneHandles(agentId);
        opts.storeOptions?.onAgentLoaded?.(agentId, survivingHandles);
        pruneOrphanCloneWorkspaces(this.workspaceRootDir, agentId, preservedHandles);
        for (const clone of surviving) {
          armCloneGcTimer(this.lifecycleHost, agentId, clone.handle);
        }
      },
    });
    this.eventHost = {
      store: this.store,
      idleTimeoutMs: this.idleTimeoutMs,
      stuckTurnTimeoutMs: this.stuckTurnTimeoutMs,
      sendRetryBaseMs: this.sendRetryBaseMs,
      maxConsecutiveSendFailures: this.maxConsecutiveSendFailures,
      isClosing: () => this.closing,
      isCurrentEntry: (entry) => this.entries.get(entryKey(entry.agentId, entry.handle)) === entry,
      resolveMainHandle: (agentId) => this.opts.resolveMainAgent(agentId)?.handle ?? null,
      setCloneWorking: (entry, working) => this.setCloneWorking(entry, working),
      wakeMainBot: (agentId, mainHandle) => this.wakeMainBot(agentId, mainHandle),
      hibernateEntry: (entry) => this.hibernateEntry(entry),
      onCloneIdle: (entry) => this.handleCloneIdle(entry),
      onCloneModelObserved: (entry) => this.handleCloneModelObserved(entry),
      fallbackFromStaleResume: (entry) => this.fallbackFromStaleResume(entry),
      terminateCloneWithNotice: (agentId, handle, reasonText) =>
        this.terminateCloneWithNotice(agentId, handle, reasonText),
      postCloneNoticeAndWake: (agentId, handle, mainHandle, reasonText) =>
        this.postCloneNoticeAndWake(agentId, handle, mainHandle, reasonText),
      onCloneTokenUsage: opts.onCloneTokenUsage,
      onCloneProviderQuota: opts.onCloneProviderQuota,
      onCloneTurnEnded: opts.onCloneTurnEnded,
      tokenCounters: this.tokenCounters,
      rateLimitRecovery: this.rateLimitRecovery,
      onMemoryTokenTelemetry: opts.onMemoryTokenTelemetry,
      onOpTelemetry: opts.onOpTelemetry,
      onRuntimeSpawnFailed: opts.onRuntimeSpawnFailed,
      onRuntimeSessionEstablished: opts.onRuntimeSessionEstablished,
      onRuntimeError: opts.onRuntimeError,
      onError: opts.onError,
    };
    this.lifecycleHost = {
      store: this.store,
      broker: opts.broker,
      workspaceRootDir: this.workspaceRootDir,
      entries: this.entries,
      inFlightStarts: this.inFlightStarts,
      inFlightHibernations: this.inFlightHibernations,
      inFlightStops: this.inFlightStops,
      gcTimers: this.gcTimers,
      clearEpochs: this.clearEpochs,
      inactivityDeleteMs: this.inactivityDeleteMs,
      maxLifetimeMs: this.maxLifetimeMs,
      ...(opts.accountRolloverGraceMs !== undefined ? { accountRolloverGraceMs: opts.accountRolloverGraceMs } : {}),
      eventHost: this.eventHost,
      isClosing: () => this.closing,
      entryKey,
      resolveMainAgent: (agentId) => this.opts.resolveMainAgent(agentId),
      openSession: (input) => this.opts.openSession(input),
      activeAccountIdFor: opts.activeAccountIdFor,
      activeSessionScopeFor: opts.activeSessionScopeFor,
      onCloneActivityChange: opts.onCloneActivityChange,
      onClonesChanged: opts.onClonesChanged,
      onError: opts.onError,
      clearGcTimer: (key) => this.clearGcTimer(key),
      wakeMainBot: (agentId, mainHandle) => this.wakeMainBot(agentId, mainHandle),
      postCloneNoticeAndWake: (agentId, handle, mainHandle, reasonText) =>
        this.postCloneNoticeAndWake(agentId, handle, mainHandle, reasonText),
      wakeClone: (agentId, cloneHandle) => this.wakeClone(agentId, cloneHandle),
      recoverClone: (agentId, handle) => this.recoverClone(agentId, handle),
      deleteClone: (agentId, handleRaw, options) => this.deleteClone(agentId, handleRaw, options),
      hardDeleteClone: (agentId, handleRaw) => this.hardDeleteClone(agentId, handleRaw),
      drainPendingOwnerDmDeletes: (agentId) => this.drainPendingOwnerDmDeletes(agentId),
      ownerDmHttp: opts.ownerDmHttp,
    };
    if ((opts.softDeleteGcIntervalMs ?? 0) > 0) this.startSoftDeleteGcTimer(opts.softDeleteGcIntervalMs);
  }

  startSoftDeleteGcTimer(intervalMs = DEFAULT_SOFT_DELETE_GC_INTERVAL_MS): void {
    if (this.softDeleteGcTimer) { clearInterval(this.softDeleteGcTimer); this.softDeleteGcTimer = null; }
    if (this.closing || intervalMs <= 0) return;
    this.softDeleteGcTimer = setInterval(() => {
      if (this.closing) return;
      try {
        this.purgeExpiredDeletedClones();
      } catch (err) {
        this.opts.onError?.("*", "soft-delete-gc", err);
      }
    }, intervalMs);
    this.softDeleteGcTimer.unref?.();
  }

  private cleanupPurgedAgentClones(agentId: string, handles: readonly string[], hasRemainingClones: boolean): void {
    for (const handle of handles) {
      try {
        this.opts.broker.revokeClone(agentId, handle);
        this.tokenCounters.delete(entryKey(agentId, handle));
        cleanupCloneWorkspace(cloneWorkspaceDir(this.workspaceRootDir, agentId, handle));
      } catch (err) {
        this.opts.onError?.(agentId, handle, err);
      }
    }
    if (handles.length > 0 && !hasRemainingClones) {
      try { fs.rmdirSync(cloneAgentWorkspaceDir(this.workspaceRootDir, agentId)); } catch { /* ignore */ }
    }
  }

  purgeExpiredDeletedClones(now = Date.now(), agentId?: string): string[] {
    if (agentId !== undefined) {
      void this.drainPendingOwnerDmDeletes(agentId);
      try {
        const { handles, hasRemainingClones } = this.store.purgeExpiredDeletedClones(agentId, now);
        this.cleanupPurgedAgentClones(agentId, handles, hasRemainingClones);
        return handles;
      } catch (err) {
        this.opts.onError?.(agentId, "soft-delete-gc", err);
        return [];
      }
    }
    drainAllPendingOwnerDmDeletesInHost(this.lifecycleHost, this.pendingDmDeleteDrains);
    const allHandles: string[] = [];
    const onError = (failedAgentId: string, err: unknown) => this.opts.onError?.(failedAgentId, "soft-delete-gc", err);
    for (const entry of this.store.purgeAllExpiredDeletedClones(now, onError)) {
      try {
        this.cleanupPurgedAgentClones(entry.agentId, entry.handles, entry.hasRemainingClones);
        allHandles.push(...entry.handles);
      } catch (err) {
        onError(entry.agentId, err);
      }
    }
    return allHandles;
  }

  activeCloneCount(): number {
    return this.entries.size + this.inFlightStarts.size;
  }

  hasWorkingClones(agentId: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.agentId === agentId && isCloneEntryWorking(entry)) return true;
    }
    return false;
  }

  workingCloneAgentIds(): string[] {
    const ids = new Set<string>();
    for (const entry of this.entries.values()) {
      if (isCloneEntryWorking(entry)) ids.add(entry.agentId);
    }
    return [...ids];
  }

  loadedCloneAgentIds(): string[] {
    const ids = new Set<string>(this.store.loadedAgentIdsWithClones());
    for (const entry of this.entries.values()) if (!entry.stopping) ids.add(entry.agentId);
    return [...ids];
  }

  listCloneSnapshots(agentId: string): HostAgentCloneSnapshot[] {
    return buildSortedCloneSnapshots(
      this.store.listClones(agentId),
      (handle) => this.entries.get(entryKey(agentId, handle)),
    );
  }

  activeBackendId(agentId: string): BuiltinBackendId | null {
    return selectActiveCloneBackendId(this.entries.values(), agentId);
  }

  activeModel(agentId: string): string | null {
    return selectActiveCloneModel(this.entries.values(), agentId);
  }

  private emitCloneActivity(entry: ActiveCloneEntry, working: boolean): void {
    const model = entry.observedModel ?? entry.configuredModel;
    this.opts.onCloneActivityChange?.(
      {
        agentId: entry.agentId,
        cloneHandle: entry.handle,
        cloneKey: `clone:${entry.agentId}:${entry.handle}`,
        ...(entry.backendId ? { backendId: entry.backendId } : {}),
        ...(model !== null ? { model } : {}),
      },
      working,
    );
  }

  private handleCloneModelObserved(entry: ActiveCloneEntry): void {
    if (entry.stopping || !entry.workingReported) return;
    this.emitCloneActivity(entry, true);
  }

  private setCloneWorking(entry: ActiveCloneEntry, working: boolean): void {
    if (working) this.clearGcTimer(entryKey(entry.agentId, entry.handle));
    entry.workingSince = working ? (entry.workingSince ?? new Date().toISOString()) : null;
    this.store.setCloneStatus(entry.agentId, entry.handle, working ? "working" : "idle");
    if (entry.workingReported === working) return;
    entry.workingReported = working;
    this.emitCloneActivity(entry, working);
  }

  private async postCloneNoticeAndWake(
    agentId: string,
    handle: string,
    mainHandle: string,
    reasonText: string,
  ): Promise<void> {
    if (this.closing || !this.opts.resolveMainAgent(agentId)) return;
    this.store.appendCloneNotice(agentId, handle, mainHandle, null, reasonText);
    this.wakeMainBot(agentId, mainHandle);
  }

  private async terminateCloneWithNotice(agentId: string, handle: string, reasonText: string): Promise<void> {
    const epoch = this.clearEpochs.get(agentId) ?? 0;
    try {
      await this.deleteClone(agentId, handle);
    } catch (err) {
      if (err instanceof LocalClonesError && err.code === "clone_not_found") return;
      this.opts.onError?.(agentId, handle, err);
    }
    if (this.closing || (this.clearEpochs.get(agentId) ?? 0) !== epoch) return;
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) return;
    await this.postCloneNoticeAndWake(agentId, handle, main.handle, reasonText);
  }

  private wakeMainBot(agentId: string, mainHandle: string): void {
    if (this.closing) return;
    if (this.mainWakeInFlight.has(agentId)) {
      this.mainWakeDirty.set(agentId, mainHandle);
      return;
    }
    const main = this.opts.resolveMainAgent(agentId);
    const autoAck = main?.idle === true;
    const batch = this.store.issueUnreadBatch(agentId, mainHandle, { isMain: true, max: 20, autoAck });
    if (batch.messages.length === 0) return;
    const msg: AgentMsg = {
      id: `${agentId}:local-clones:${randomUUID()}`,
      text: formatLocalUnreadPrompt(batch.messages, batch.hasMore, batch.ackBeaconId),
      includeWakeFooter: false,
    };
    const batchMeta: MainWakeBatchMeta = {
      channel: LOCAL_CLONES_REF,
      messages: batch.messages,
      hasMore: batch.hasMore,
      ackBeaconId: batch.ackBeaconId,
    };
    let res: boolean | void | Promise<boolean | void>;
    try {
      res = this.opts.deliverToMain(agentId, msg, batchMeta);
    } catch (err) {
      this.opts.onError?.(agentId, mainHandle, err);
      return;
    }
    if (res && typeof (res as Promise<unknown>).then === "function") {
      this.mainWakeInFlight.add(agentId);
      void (res as Promise<boolean | void>).then((ok) => {
        if (ok !== false) batch.commitDelivery();
      }).catch((err) => {
        this.opts.onError?.(agentId, mainHandle, err);
      }).finally(() => {
        this.mainWakeInFlight.delete(agentId);
        const queuedHandle = this.mainWakeDirty.get(agentId);
        if (queuedHandle !== undefined) {
          this.mainWakeDirty.delete(agentId);
          if (!this.closing && this.opts.resolveMainAgent(agentId)) {
            this.wakeMainBot(agentId, queuedHandle);
          }
        }
      });
    } else if (res !== false) {
      batch.commitDelivery();
    }
  }

  private toActiveCloneInfo(
    record: LocalCloneRecord,
    main: MainAgentCloneContext,
    entry?: ActiveCloneEntry,
  ): ActiveCloneInfo {
    const isLive = Boolean(entry && !entry.stopping);
    return {
      handle: record.handle,
      purpose: record.purpose,
      status: isLive && isCloneEntryWorking(entry!) ? "working" : "idle",
      backend: (isLive ? entry!.backendId : null) ?? record.override?.backendId ?? main.backendId ?? record.backendId ?? null,
      model: isLive
        ? (entry!.observedModel ?? entry!.configuredModel ?? record.override?.model ?? null)
        : (record.override?.model ?? (!record.override ? (main.model ?? null) : null)),
      createdAt: record.createdAt,
      ...(record.ownerDmRef ? { ownerDmRef: record.ownerDmRef } : {}),
    };
  }

  async createClone(
    agentId: string,
    purpose: string,
    options?: CreateCloneOptions,
  ): Promise<ActiveCloneInfo & { channel: string; status: "idle" }> {
    if (this.closing) throw new LocalClonesError(503, "daemon_stopping", "daemon is shutting down");
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
    const startEpoch = this.clearEpochs.get(agentId) ?? 0;

    const override = validateCloneOverride(options, main.backendId, this.opts.machineService);
    this.purgeExpiredDeletedClones(Date.now(), agentId);
    expireInactiveAgentClones(this.lifecycleHost, agentId);
    const cleanPurpose = this.store.validateCreateClone(agentId, purpose);
    const ownerDm = await createOwnerDmThread(
      this.opts.broker.upstreamBaseUrl, agentId, main.runnerKey ?? "", cleanPurpose, this.opts.ownerDmHttp,
    );
    const hasMainAfterDm = Boolean(this.opts.resolveMainAgent(agentId));
    if (
      this.closing
      || (this.clearEpochs.get(agentId) ?? 0) !== startEpoch
      || !hasMainAfterDm
    ) {
      if (ownerDm && (this.closing || hasMainAfterDm)) {
        this.store.addPendingOwnerDmDelete(agentId, ownerDm.channelId);
        if (!this.closing) void this.drainPendingOwnerDmDeletes(agentId);
      }
      throw this.closing
        ? new LocalClonesError(503, "daemon_stopping", "daemon is shutting down")
        : new LocalClonesError(409, "clone_cancelled", `main bot ${agentId} was stopped or removed`);
    }
    let record: LocalCloneRecord;
    try {
      record = this.store.createClone(agentId, main.handle, cleanPurpose, override, ownerDm);
      await launchCloneSession(this.lifecycleHost, { agentId, record, isCreate: true, initialPendingWake: false });
    } catch (err) {
      if (
        ownerDm
        && (this.closing || Boolean(this.opts.resolveMainAgent(agentId)))
        && !this.store.findByOwnerDmChannelId(agentId, ownerDm.channelId)
      ) {
        this.store.addPendingOwnerDmDelete(agentId, ownerDm.channelId);
        if (!this.closing) void this.drainPendingOwnerDmDeletes(agentId);
      }
      throw err;
    }
    this.opts.onClonesChanged?.(agentId);
    return {
      ...this.toActiveCloneInfo(record, main, this.entries.get(entryKey(agentId, record.handle))),
      channel: LOCAL_CLONES_REF,
      status: "idle",
    };
  }

  wakeOrCreateSidechatClone(
    agentId: string,
    channelId: string,
    channelRef: string,
    latestSeq: number,
    title?: string,
  ): Promise<boolean> {
    return wakeOrCreateSidechatCloneInHost(this.lifecycleHost, { agentId, channelId, channelRef, latestSeq, title });
  }

  syncOwnerDmThreadTitle(agentId: string, channelId: string, title: string): boolean {
    return syncOwnerDmThreadTitleInHost(this.lifecycleHost, agentId, channelId, title);
  }

  drainPendingOwnerDmDeletes(agentId: string, skipChannelId?: string): Promise<void> {
    return drainPendingOwnerDmDeletesInHost(this.lifecycleHost, agentId, this.pendingDmDeleteDrains, skipChannelId);
  }

  listActiveOwnerDmChannelIds(agentId: string): string[] {
    return this.store.listActiveOwnerDmChannelIds(agentId);
  }

  touchCloneLastSpokeAt(agentId: string, handle: string): void {
    this.store.touchCloneLastSpokeAt(agentId, handle);
    armCloneGcTimer(this.lifecycleHost, agentId, handle);
  }

  listActiveClones(agentId: string): ActiveCloneInfo[] {
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
    this.purgeExpiredDeletedClones(Date.now(), agentId);
    expireInactiveAgentClones(this.lifecycleHost, agentId);
    return this.store.listClones(agentId).map((record) => (
      this.toActiveCloneInfo(record, main, this.entries.get(entryKey(agentId, record.handle)))
    ));
  }

  private async removeClone(
    agentId: string,
    handleRaw: string,
    mode: "soft_delete" | "hard_delete",
    options?: { preserveOwnerDm?: boolean; clearOwnerDm?: boolean },
  ): Promise<{ handle: string; deletedAtMs: number }> {
    const preserveOwnerDm = options?.preserveOwnerDm === true;
    const clearOwnerDm = options?.clearOwnerDm ?? !preserveOwnerDm;
    const clean = normalizeHandle(handleRaw);
    if (!clean) throw new LocalClonesError(400, "invalid_handle", "clone handle is required");
    const now = Date.now();
    const isSoft = mode === "soft_delete";
    if (isSoft) this.purgeExpiredDeletedClones(now, agentId);
    const key = entryKey(agentId, clean);
    this.clearGcTimer(key);
    this.rateLimitRecovery.delete(key);
    const releaseHandle = this.store.reserveHandle(agentId, clean);
    try {
      const cloneOwnerDmChannelId = isSoft ? this.store.getClone(agentId, clean)?.ownerDmChannelId : undefined;
      const ownerDmChannelIdToDelete = !preserveOwnerDm ? cloneOwnerDmChannelId : undefined;
      if (ownerDmChannelIdToDelete) this.store.addPendingOwnerDmDelete(agentId, ownerDmChannelIdToDelete);
      else if (clearOwnerDm && cloneOwnerDmChannelId) {
        this.store.removePendingOwnerDmDelete(agentId, cloneOwnerDmChannelId);
      }
      // Synchronously claim removal in the store BEFORE any `await` so concurrent
      // wakeClone / sendMessage / duplicate deleteClone calls never respawn or double-delete.
      const existing = isSoft
        ? this.store.softDeleteClone(
            agentId, clean, now, (evicted) => this.cleanupPurgedAgentClones(agentId, evicted, true), clearOwnerDm,
          )
        : this.store.deleteClone(agentId, clean);
      this.clearGcTimer(key);
      const inFlight = this.inFlightStarts.get(key);
      const cancelledInFlight = Boolean(inFlight && !inFlight.cancelled);
      if (inFlight) {
        inFlight.cancelled = true;
        if (isSoft) inFlight.preservedBySoftDelete = true;
        inFlight.rewakeAfterCancel = false;
      }
      const entry = this.entries.get(key);
      const wasReportedWorking = Boolean(entry?.workingReported);
      const stop = (e: ActiveCloneEntry) =>
        teardownCloneEntry(this.lifecycleHost, e, { mode: isSoft ? "soft_delete" : "hard_delete" });
      const entryStop = entry ? stop(entry) : null;
      const pendingHibernation = this.inFlightHibernations.get(key);

      if (!existing && !entry && !cancelledInFlight) {
        if (isSoft && this.store.getDeletedClone(agentId, clean)) {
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
      const hibernationToAwait = pendingHibernation ?? this.inFlightHibernations.get(key);
      if (hibernationToAwait) await hibernationToAwait.catch(() => {});
      const resolvedHandle = existing?.handle ?? entry?.handle ?? clean;
      const lateEntry = this.entries.get(key);
      if (lateEntry && !this.store.getClone(agentId, resolvedHandle)) {
        await stop(lateEntry).catch(() => {});
      }
      const stillPersisted = isSoft
        ? Boolean(this.store.getClone(agentId, resolvedHandle))
        : this.store.hasAnyPersistedClone(agentId, resolvedHandle);
      if (!stillPersisted && !this.entries.has(key) && !this.inFlightStarts.has(key)) {
        this.opts.broker.revokeClone(agentId, resolvedHandle);
        if (resolvedHandle.toLowerCase() !== clean.toLowerCase()) {
          this.opts.broker.revokeClone(agentId, clean);
        }
        if (!isSoft) {
          this.tokenCounters.delete(entryKey(agentId, resolvedHandle));
          cleanupCloneWorkspace(cloneWorkspaceDir(this.workspaceRootDir, agentId, resolvedHandle));
          if (this.store.listPreservedCloneHandles(agentId).length === 0) {
            try { fs.rmdirSync(cloneAgentWorkspaceDir(this.workspaceRootDir, agentId)); } catch { /* ignore */ }
          }
        }
      }
      if (!wasReportedWorking) this.opts.onClonesChanged?.(agentId);
      if (ownerDmChannelIdToDelete) {
        await deleteSinglePendingOwnerDmInHost(this.lifecycleHost, agentId, ownerDmChannelIdToDelete);
        void this.drainPendingOwnerDmDeletes(agentId, ownerDmChannelIdToDelete);
      }
      return { handle: resolvedHandle, deletedAtMs: existing?.deletedAt ?? now };
    } finally {
      releaseHandle();
    }
  }

  async deleteClone(
    agentId: string, handleRaw: string, options?: { preserveOwnerDm?: boolean; clearOwnerDm?: boolean },
  ): Promise<{ deleted: true; handle: string; softDeleted: true; expiresAt: string }> {
    const { handle, deletedAtMs } = await this.removeClone(agentId, handleRaw, "soft_delete", options);
    return { deleted: true, handle, softDeleted: true, expiresAt: new Date(deletedAtMs + Math.max(0, this.store.softDeleteTtlMs)).toISOString() };
  }

  private async hardDeleteClone(agentId: string, handleRaw: string): Promise<{ deleted: true; handle: string }> {
    return { deleted: true, handle: (await this.removeClone(agentId, handleRaw, "hard_delete")).handle };
  }

  async recoverClone(
    agentId: string, handleRaw: string,
  ): Promise<ActiveCloneInfo & { recovered: string; channel: string; status: "idle" }> {
    if (this.closing) throw new LocalClonesError(503, "daemon_stopping", "daemon is shutting down");
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
    const clean = normalizeHandle(handleRaw);
    if (!clean) throw new LocalClonesError(400, "invalid_handle", "clone handle is required");
    const now = Date.now();
    this.purgeExpiredDeletedClones(now, agentId);
    expireInactiveAgentClones(this.lifecycleHost, agentId);
    const deleted = this.store.getDeletedClone(agentId, clean);
    if (deleted?.override?.backendId && this.opts.machineService) {
      assertBackendAvailable(this.opts.machineService, deleted.override.backendId, {
        allowRetired: deleted.override.backendId === main.backendId,
      });
    }
    const record = await recoverCloneInHost(
      this.lifecycleHost,
      agentId,
      clean,
      main.runnerKey ?? "",
      deleted,
    );
    armCloneGcTimer(this.lifecycleHost, agentId, record.handle);
    this.opts.onClonesChanged?.(agentId);
    return { recovered: record.handle, ...this.toActiveCloneInfo(record, main), channel: LOCAL_CLONES_REF, status: "idle" };
  }

  listDeletedClones(agentId: string): SoftDeletedCloneInfo[] {
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
    const now = Date.now();
    this.purgeExpiredDeletedClones(now, agentId);
    return this.store.listDeletedClones(agentId, now).map((item) => ({
      ...item,
      backend: item.backend ?? main.backendId ?? null,
    }));
  }

  async hibernateAgentClones(
    agentId: string,
    options?: { skipPinned?: boolean; clearRecovery?: boolean },
  ): Promise<void> {
    const skipPinned = options?.skipPinned === true;
    if (!skipPinned) {
      this.clearEpochs.set(agentId, (this.clearEpochs.get(agentId) ?? 0) + 1);
      this.mainWakeDirty.delete(agentId);
    }
    const keyPrefix = `${agentId}::`;
    if (options?.clearRecovery) {
      for (const key of [...this.rateLimitRecovery.keys()]) {
        if (key.startsWith(keyPrefix)) this.rateLimitRecovery.delete(key);
      }
    }
    const pendingStarts: Promise<void>[] = [];
    for (const [key, inFlight] of this.inFlightStarts) {
      if (!key.startsWith(keyPrefix)) continue;
      if (skipPinned && inFlight.pinned) continue;
      inFlight.cancelled = true;
      inFlight.rewakeAfterCancel = false;
      pendingStarts.push(inFlight.done.catch(() => {}));
    }
    const active = [...this.entries.values()].filter((e) => e.agentId === agentId && !(skipPinned && e.pinned));
    const existingStops = skipPinned ? [] : [...(this.inFlightStops.get(agentId) ?? [])];
    const hibernatePromises = active.map((entry) => this.hibernateEntry(entry));
    await Promise.allSettled([...pendingStarts, ...hibernatePromises, ...existingStops]);
  }

  async wipeAgent(agentId: string): Promise<void> {
    await wipeAgentInHost(this.lifecycleHost, agentId, this.mainWakeDirty);
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    if (this.softDeleteGcTimer) { clearInterval(this.softDeleteGcTimer); this.softDeleteGcTimer = null; }
    this.mainWakeDirty.clear();
    this.rateLimitRecovery.clear();
    clearTimerMapByPrefix(this.gcTimers);
    const agentIds = new Set<string>();
    for (const entry of this.entries.values()) agentIds.add(entry.agentId);
    for (const inFlight of this.inFlightStarts.values()) {
      inFlight.cancelled = true;
      inFlight.rewakeAfterCancel = false;
    }
    const pendingStarts = [...this.inFlightStarts.values()].map((i) => i.done.catch(() => {}));
    const all = [...this.entries.values()];
    const stopPromises = all.map((entry) => this.hibernateEntry(entry));
    const existingStops: Promise<void>[] = [];
    for (const set of this.inFlightStops.values()) {
      for (const p of set) existingStops.push(p);
    }
    await Promise.allSettled([...pendingStarts, ...stopPromises, ...existingStops]);
    for (const agentId of agentIds) {
      this.opts.broker.revokeAllClones(agentId);
    }
    this.store.closeAll();
  }

  sendMessage(
    agentId: string,
    sender: { isMain: boolean; cloneHandle?: string },
    input: { threadSeq: number | null; text: string; attachments?: AgentAttachmentRef[]; replyToSeq?: number; ack?: string },
  ): SendResponse {
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
    this.purgeExpiredDeletedClones(Date.now(), agentId);
    expireInactiveAgentClones(this.lifecycleHost, agentId);

    let senderHandle = main.handle;
    if (!sender.isMain) {
      if (!sender.cloneHandle || !this.store.getClone(agentId, sender.cloneHandle)) {
        throw new LocalClonesError(403, "clone_not_found", "local clone is no longer active");
      }
      senderHandle = sender.cloneHandle;
    }

    const acked = typeof input.ack === "string" && input.ack.trim().length > 0
      ? this.store.ackBeacon(agentId, senderHandle, input.ack, sender.isMain)
      : null;

    const alignment = this.store.checkAlignment(agentId, senderHandle, input.threadSeq, sender.isMain);
    if (alignment.blocked) {
      const ackFlag = acked === null && typeof input.ack === "string" && input.ack.trim().length > 0
        ? ` --ack ${input.ack.trim()}`
        : "";
      const hint =
        `Run \`alook inbox pull${ackFlag}\` and READ the new messages `
        + "before deciding whether to resend, adjust, or skip your message.";
      throw new LocalClonesError(
        409,
        "channel_not_aligned",
        `channel not aligned: ${alignment.unreadCount} unread message(s) in ${alignment.channel}`
          + ` (latest ${alignment.latestMsgRef}). ${hint}`,
        { hint },
      );
    }

    const result = this.store.appendMessage(agentId, {
      senderHandle,
      isMain: sender.isMain,
      mainHandle: main.handle,
      threadSeq: input.threadSeq,
      text: input.text,
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      replyToSeq: input.replyToSeq,
    });

    const mainLower = normalizeHandle(main.handle).toLowerCase();
    for (const target of result.wakeTargets) {
      if (normalizeHandle(target).toLowerCase() === mainLower) {
        this.wakeMainBot(agentId, main.handle);
      } else {
        this.wakeClone(agentId, target);
      }
    }

    return {
      state: "sent",
      message: result.message,
    };
  }

  hasLocalBeacon(agentId: string, sender: { isMain: boolean; cloneHandle?: string }, beaconId: string): boolean {
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) return false;
    const handle = sender.isMain ? main.handle : sender.cloneHandle;
    if (!handle) return false;
    return this.store.hasLocalBeacon(agentId, handle, beaconId, sender.isMain);
  }

  hasUnreadForMember(agentId: string, sender: { isMain: boolean; cloneHandle?: string }): boolean {
    const main = this.opts.resolveMainAgent(agentId);
    const handle = main ? (sender.isMain ? main.handle : sender.cloneHandle) : undefined;
    return handle ? this.store.hasUnreadForMember(agentId, handle, sender.isMain) : false;
  }

  pullInbox(
    agentId: string,
    sender: { isMain: boolean; cloneHandle?: string },
    options: { ack?: string; max?: number; threadSeq?: number | null } = {},
  ) {
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
    let memberHandle = main.handle;
    if (!sender.isMain) {
      if (!sender.cloneHandle || !this.store.getClone(agentId, sender.cloneHandle)) {
        throw new LocalClonesError(403, "clone_not_found", "local clone is no longer active");
      }
      memberHandle = sender.cloneHandle;
    }
    return this.store.pullInbox(agentId, memberHandle, {
      isMain: sender.isMain,
      ack: options.ack,
      max: options.max,
      ...(options.threadSeq !== undefined ? { threadSeq: options.threadSeq } : {}),
    });
  }

  readHistory(
    agentId: string,
    query: { threadSeq: number | null; before?: number; after?: number; around?: number; limit?: number },
  ): Page<Message> {
    return this.store.readHistory(agentId, query);
  }

  listMembers(agentId: string): ChannelMemberResult {
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
    this.purgeExpiredDeletedClones(Date.now(), agentId);
    expireInactiveAgentClones(this.lifecycleHost, agentId);
    const members = this.store.listMembers(agentId, main);
    return {
      visibility: "private",
      members,
      hasMore: false,
    };
  }

  wakeClone(agentId: string, cloneHandle: string): void {
    if (this.closing) return;
    const key = entryKey(agentId, cloneHandle);
    this.clearGcTimer(key);
    const entry = this.entries.get(key);
    if (!entry) {
      const inFlight = this.inFlightStarts.get(key);
      if (inFlight) {
        if (!inFlight.cancelled) {
          inFlight.pendingWake = true;
        } else if (this.store.getClone(agentId, cloneHandle)) {
          inFlight.rewakeAfterCancel = true;
        }
        return;
      }
      const persisted = this.store.getClone(agentId, cloneHandle);
      if (!persisted || this.expireCloneIfDue(agentId, persisted)) return;
      void launchCloneSession(this.lifecycleHost, {
        agentId,
        record: persisted,
        isCreate: false,
        initialPendingWake: true,
      });
      return;
    }
    if (entry.stopping) return;
    if (!isCloneEntryWorking(entry)) {
      const persisted = this.store.getClone(agentId, entry.handle);
      if (!persisted || this.expireCloneIfDue(agentId, persisted)) return;
    }
    entry.dirty = true;
    if (!entry.steeringInFlight && (!entry.busy || canSteerEntry(entry))) {
      void flushCloneEntry(this.eventHost, entry);
    }
  }

  private fallbackFromStaleResume(entry: ActiveCloneEntry): void {
    if (entry.stopping) return;
    const { agentId, handle } = entry;
    entry.discardTokenReminder = true;
    this.store.setCloneExternalSessionId(agentId, handle, null);
    this.tokenCounters.delete(entryKey(agentId, handle));
    void this.hibernateEntry(entry);
    if (!this.closing && this.store.getClone(agentId, handle)) this.wakeClone(agentId, handle);
  }

  private hibernateEntry(entry: ActiveCloneEntry): Promise<void> {
    return teardownCloneEntry(this.lifecycleHost, entry, { mode: "hibernate" });
  }

  rolloverIdleSessions(
    backends: readonly BuiltinBackendId[],
    options?: RolloverBackendSessionsOptions,
  ): Promise<CloneRolloverResult> {
    return rolloverIdleCloneSessions(this.lifecycleHost, backends, options);
  }

  private expireCloneIfDue(agentId: string, clone: LocalCloneRecord): boolean {
    const expiryAt = computeCloneExpiryAt(clone, this.inactivityDeleteMs, this.maxLifetimeMs);
    if (expiryAt === null || Date.now() < expiryAt) return false;
    const expire = clone.ownerDmChannelId
      ? this.deleteClone(agentId, clone.handle, { preserveOwnerDm: true })
      : this.hardDeleteClone(agentId, clone.handle);
    void expire.catch(() => {});
    return true;
  }

  private handleCloneIdle(entry: ActiveCloneEntry): void {
    if (this.closing || entry.stopping || entry.steeringInFlight || isCloneEntryWorking(entry)) return;
    if (handleCloneIdleRollover(this.lifecycleHost, entry)) return;
    const current = this.store.getClone(entry.agentId, entry.handle);
    if (!current || this.expireCloneIfDue(entry.agentId, current)) return;
    armCloneGcTimer(this.lifecycleHost, entry.agentId, current.handle);
  }

  private clearGcTimer(key: string): void {
    const timer = this.gcTimers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    this.gcTimers.delete(key);
  }
}
