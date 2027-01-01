import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BuiltinBackendId } from "@alook/agent-driver";
import type { HostAgentCloneSnapshot } from "@alook/shared";
import {
  DAEMON_CLONE_LIFECYCLE_ERROR_CODES, DAEMON_CLONE_LIFECYCLE_EVENT, type DaemonCloneLifecycleTarget,
} from "@alook/shared/analytics";
import {
  buildSortedCloneSnapshots,
  clearTimerMapByPrefix,
  computeCloneExpiryAt,
} from "./clone-snapshots.js";
import type { MemoryTokenTelemetryEvent, TokenMilestoneCounter } from "../memory/size-reminder.js";
import type { CredentialBroker } from "../credentials/credential-broker.js";
import type { AgentMsg } from "../manager/manager-policy.js";
import type { AgentProcessManager } from "../manager/manager-runtime.js";
import type {
  DaemonAgentSession,
  ManagerRuntimeOpts,
  RolloverBackendSessionsOptions,
  WorkloadLiveSnapshot,
} from "../manager/manager-trace-types.js";
import {
  LOCAL_CLONES_REF,
  type AgentAttachmentRef,
  type ChannelMemberResult,
  type Message,
  type Page,
  type SendResponse,
} from "../server/contract.js";
import type { ActiveSessionScopeForFn } from "../accounts/account-env.js";
import type { ResolveAccountEnvFn } from "../accounts/account-store.js";
import { formatLocalUnreadPrompt } from "../manager/unread-delivery.js";
import { emitOpError, type DaemonOpEvent } from "../telemetry/op-telemetry-buffer.js";
import {
  createOwnedCloneSupervisor,
  launchCloneSession,
  stopAgentCloneWorkloadsInHost,
  stopCloneWorkloadInHost,
  wakeCloneInHost,
} from "./clone-workload.js";
import {
  armCloneGcTimer,
  clearCloneStateMapsInHost,
  clearGcTimerInHost,
  cloneEntryKey as entryKey,
  cloneWorkloadId,
  createOwnerDmThread,
  deleteSinglePendingOwnerDmInHost,
  drainAllPendingOwnerDmDeletesInHost,
  drainPendingOwnerDmDeletesInHost,
  ensureMainRuntimeInHost,
  expireInactiveAgentClones,
  isCloneBusyOrTransitioningInHost,
  isCloneWorkloadActiveInHost,
  recoverCloneInHost,
  recoverPendingRateLimitClonesInHost,
  syncOwnerDmThreadTitleInHost,
  wakeOrCreateSidechatCloneInHost,
  wipeAgentInHost,
  type CloneLifecycleHost,
  type CloneRateLimitRecoveryState,
  type MainAgentCloneContext,
  type OpenCloneSessionInput,
  type OwnerDmHttpOptions,
  type WorkloadConfigMeta,
} from "./runtime-lifecycle.js";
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
  buildBotHostConfig,
  cleanupCloneWorkspace,
  cloneAgentWorkspaceDir,
  cloneWorkspaceDir,
  pruneOrphanCloneWorkspaces,
  type CloneActivityChangeEvent,
  type CloneProviderQuotaEvent,
  type CloneTokenUsageEvent,
  type CloneTurnEndedEvent,
} from "./workspace.js";

export {
  buildBotHostConfig,
  type CloneActivityChangeEvent,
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

export interface CloneRolloverResult {
  rolledOver: number;
  deferred: number;
  recovered: number;
}

interface MainWakeBatchMeta { channel: string; messages: Message[]; hasMore: boolean; ackBeaconId: string | null }

export interface LocalCloneRuntimeOptions {
  stateDir: string;
  broker: CredentialBroker;
  getSupervisor?: () => AgentProcessManager | null;
  machineService?: CloneMachineRuntimeReader;
  storeOptions?: LocalClonesStoreOptions;
  resolveMainAgent: (agentId: string) => MainAgentCloneContext | null;
  ensureMainRuntime?: (agentId: string) => Promise<void>;
  isStopping?: () => boolean;
  openSession: (input: OpenCloneSessionInput) => Promise<DaemonAgentSession>;
  deliverToMain: (agentId: string, message: AgentMsg, batchMeta?: MainWakeBatchMeta) => boolean | void | Promise<boolean | void>;
  onCloneActivityChange?: (clone: CloneActivityChangeEvent, working: boolean) => void;
  onClonesChanged?: (agentId: string) => void;
  onCloneTokenUsage?: (info: CloneTokenUsageEvent) => void;
  onCloneProviderQuota?: (info: CloneProviderQuotaEvent) => void;
  onCloneTurnEnded?: (info: CloneTurnEndedEvent) => void;
  onMemoryTokenTelemetry?: (event: MemoryTokenTelemetryEvent) => void;
  onOpTelemetry?: (event: DaemonOpEvent) => void;
  activeAccountIdFor?: (backendId: BuiltinBackendId, options?: { hasCustomEndpoint?: boolean }) => string | null;
  activeSessionScopeFor?: ActiveSessionScopeForFn;
  resolveAccountEnv?: ResolveAccountEnvFn;
  sessionSupportsBatchPreparation?: boolean;
  onRuntimeSpawnFailed?: (runtimeId: string, reason: string) => void;
  onRuntimeSessionEstablished?: (runtimeId: string) => void;
  onRuntimeError?: ManagerRuntimeOpts["onRuntimeError"];
  onError?: (agentId: string, cloneHandle: string, error: unknown) => void;
  idleTimeoutMs?: number;
  inactivityDeleteMs?: number;
  maxLifetimeMs?: number;
  stuckTurnTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  accountRolloverGraceMs?: number;
  softDeleteTtlMs?: number;
  softDeleteGcIntervalMs?: number;
  ownerDmHttp?: OwnerDmHttpOptions;
}

const DEFAULT_CLONE_IDLE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_CLONE_INACTIVITY_DELETE_MS = 6 * 60 * 60_000;
const DEFAULT_CLONE_MAX_LIFETIME_MS = 72 * 60 * 60_000;
const CLONE_LIFECYCLE_ERROR_SET = new Set<string>(DAEMON_CLONE_LIFECYCLE_ERROR_CODES.filter(Boolean));

export class LocalCloneRuntime {
  readonly store: LocalClonesStore;
  private readonly workspaceRootDir: string;
  private ownedSupervisor: AgentProcessManager | null = null;
  private readonly workloadConfigs = new Map<string, WorkloadConfigMeta>();
  private readonly tokenCounters = new Map<string, TokenMilestoneCounter>();
  private readonly rateLimitRecovery = new Map<string, CloneRateLimitRecoveryState>();
  private readonly deferredPreHandshakeSteers = new Set<string>();
  private readonly inFlightSteerBatches = new Set<string>();
  private readonly pendingCoalescedSteers = new Set<string>();
  private readonly inFlightPreopens = new Map<string, Promise<void>>();
  private readonly inFlightRuntimeHydrations = new Map<string, Promise<void>>();
  private readonly pendingHydrationWakes = new Map<string, { deleteEpoch: number; clearEpoch: number }>();
  private readonly gcTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private softDeleteGcTimer: ReturnType<typeof setInterval> | null = null;
  private readonly clearEpochs = new Map<string, number>();
  private readonly cloneDeleteEpochs = new Map<string, number>();
  private readonly hibernatingWorkloads = new Map<string, { rewake: boolean }>();
  private readonly pendingDmDeleteDrains = new Map<string, Promise<void>>();
  private readonly mainWakeInFlight = new Set<string>();
  private readonly mainWakeDirty = new Map<string, string>();
  private readonly idleTimeoutMs: number;
  private readonly inactivityDeleteMs: number;
  private readonly maxLifetimeMs: number;
  private readonly lifecycleHost: CloneLifecycleHost;
  private closing = false;

  constructor(private readonly opts: LocalCloneRuntimeOptions) {
    this.workspaceRootDir = path.join(opts.stateDir, "workspaces");
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_CLONE_IDLE_TIMEOUT_MS;
    this.inactivityDeleteMs = opts.inactivityDeleteMs ?? DEFAULT_CLONE_INACTIVITY_DELETE_MS;
    this.maxLifetimeMs = opts.maxLifetimeMs ?? DEFAULT_CLONE_MAX_LIFETIME_MS;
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
    this.lifecycleHost = {
      opts,
      store: this.store,
      broker: opts.broker,
      workspaceRootDir: this.workspaceRootDir,
      gcTimers: this.gcTimers,
      clearEpochs: this.clearEpochs,
      workloadConfigs: this.workloadConfigs,
      cloneDeleteEpochs: this.cloneDeleteEpochs,
      inFlightPreopens: this.inFlightPreopens,
      inFlightRuntimeHydrations: this.inFlightRuntimeHydrations,
      pendingHydrationWakes: this.pendingHydrationWakes,
      hibernatingWorkloads: this.hibernatingWorkloads,
      inactivityDeleteMs: this.inactivityDeleteMs,
      maxLifetimeMs: this.maxLifetimeMs,
      idleTimeoutMs: this.idleTimeoutMs,
      deferredPreHandshakeSteers: this.deferredPreHandshakeSteers,
      inFlightSteerBatches: this.inFlightSteerBatches,
      pendingCoalescedSteers: this.pendingCoalescedSteers,
      tokenCounters: this.tokenCounters,
      rateLimitRecovery: this.rateLimitRecovery,
      isClosing: () => this.closing || Boolean(this.opts.isStopping?.()),
      supervisor: () => this.supervisor(),
      syncOwnedTickTimer: () => this.syncOwnedTickTimer(),
      resolveMainAgent: (agentId) => this.opts.resolveMainAgent(agentId),
      onClonesChanged: opts.onClonesChanged,
      onError: opts.onError,
      postCloneNoticeAndWake: (agentId, handle, mainHandle, reasonText) =>
        this.postCloneNoticeAndWake(agentId, handle, mainHandle, reasonText),
      wakeClone: (agentId, cloneHandle) => this.wakeClone(agentId, cloneHandle),
      preopenAndWakeClone: (agentId, record) => this.preopenAndWakeClone(agentId, record),
      stopAgentCloneWorkloads: (agentId, mode) => this.stopAgentCloneWorkloads(agentId, mode),
      recoverClone: (agentId, handle) => this.recoverClone(agentId, handle),
      deleteClone: (agentId, handleRaw, options) => this.deleteClone(agentId, handleRaw, options),
      hardDeleteClone: (agentId, handleRaw) => this.hardDeleteClone(agentId, handleRaw),
      drainPendingOwnerDmDeletes: (agentId) => this.drainPendingOwnerDmDeletes(agentId),
      expireCloneIfDue: (agentId, clone) => this.expireCloneIfDue(agentId, clone),
      terminateCloneWithNotice: (agentId, handle, reasonText) =>
        this.terminateCloneWithNotice(agentId, handle, reasonText),
      ownerDmHttp: opts.ownerDmHttp,
    };
    if ((opts.softDeleteGcIntervalMs ?? 0) > 0) this.startSoftDeleteGcTimer(opts.softDeleteGcIntervalMs);
  }

  private supervisor(): AgentProcessManager {
    const shared = this.opts.getSupervisor?.();
    if (shared && typeof shared.registerWorkload === "function") return shared;
    return (this.ownedSupervisor ??= createOwnedCloneSupervisor(this.opts, this.idleTimeoutMs));
  }

  private syncOwnedTickTimer(): void {
    if (!this.ownedSupervisor) return;
    const needTick = !this.closing && (
      (this.idleTimeoutMs > 0 && this.activeCloneCount() > 0)
      || ((this.opts.stuckTurnTimeoutMs ?? 1) > 0 && this.workingCloneAgentIds().length > 0)
    );
    if (needTick) this.ownedSupervisor.start();
    else this.ownedSupervisor.stopTick();
  }

  private async preopenAndWakeClone(agentId: string, record: LocalCloneRecord): Promise<void> {
    await launchCloneSession(this.lifecycleHost, agentId, record, this.clearEpochs.get(agentId) ?? 0);
    this.wakeClone(agentId, record.handle);
  }

  private stopAgentCloneWorkloads(
    agentId: string,
    mode: "hibernate" | "hard_delete",
    options?: { skipPinned?: boolean },
  ): Promise<void> {
    return stopAgentCloneWorkloadsInHost(this.lifecycleHost, agentId, mode, options);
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

  private rmdirIfEmpty(agentId: string): void {
    try { fs.rmdirSync(cloneAgentWorkspaceDir(this.workspaceRootDir, agentId)); } catch {}
  }

  private cleanupPurgedAgentClones(agentId: string, handles: readonly string[], hasRemainingClones: boolean): void {
    for (const handle of handles) {
      try {
        this.opts.broker.revokeClone(agentId, handle);
        clearCloneStateMapsInHost(this.lifecycleHost, agentId, handle);
        cleanupCloneWorkspace(cloneWorkspaceDir(this.workspaceRootDir, agentId, handle));
      } catch (err) {
        this.opts.onError?.(agentId, handle, err);
      }
    }
    if (handles.length > 0 && !hasRemainingClones) this.rmdirIfEmpty(agentId);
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
    let count = 0;
    for (const wid of this.workloadConfigs.keys()) {
      if (isCloneWorkloadActiveInHost(this.lifecycleHost, wid)) count++;
    }
    return count;
  }

  hasWorkingClones(agentId: string): boolean {
    return this.supervisor().hasWorkingClones(agentId);
  }

  hasAnyBusyClones(): boolean {
    return this.supervisor().workingCloneOwnerIds().length > 0
      || this.inFlightPreopens.size > 0
      || this.inFlightSteerBatches.size > 0
      || this.inFlightRuntimeHydrations.size > 0;
  }

  workingCloneAgentIds(): string[] {
    return this.supervisor().workingCloneOwnerIds();
  }

  loadedCloneAgentIds(): string[] {
    const ids = new Set<string>(this.store.loadedAgentIdsWithClones());
    for (const [wid, meta] of this.workloadConfigs) {
      if (this.supervisor().workloadSnapshot(wid)?.live) ids.add(meta.agentId);
    }
    return [...ids];
  }

  listCloneSnapshots(agentId: string): HostAgentCloneSnapshot[] {
    return buildSortedCloneSnapshots(
      this.store.listClones(agentId),
      (handle) => this.supervisor().workloadSnapshot(cloneWorkloadId(agentId, handle)),
    );
  }

  activeBackendId(agentId: string): BuiltinBackendId | null {
    return this.supervisor().activeCloneBackendId(agentId);
  }

  activeModel(agentId: string): string | null {
    return this.supervisor().activeCloneModel(agentId);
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
    snap?: WorkloadLiveSnapshot | null,
  ): ActiveCloneInfo {
    const isLive = Boolean(snap?.live);
    return {
      handle: record.handle,
      purpose: record.purpose,
      status: isLive && snap!.working ? "working" : "idle",
      backend: (isLive ? snap!.backendId : null)
        ?? record.override?.backendId
        ?? main.backendId
        ?? record.backendId
        ?? null,
      model: isLive
        ? (snap!.observedModel ?? snap!.configuredModel ?? record.override?.model ?? null)
        : (record.override?.model ?? (!record.override ? (main.model ?? null) : null)),
      createdAt: record.createdAt,
      ...(record.ownerDmRef ? { ownerDmRef: record.ownerDmRef } : {}),
    };
  }

  private requireMain(agentId: string): MainAgentCloneContext {
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
    return main;
  }

  private async trackCloneOp<T>(target: DaemonCloneLifecycleTarget, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      const code = err instanceof LocalClonesError && CLONE_LIFECYCLE_ERROR_SET.has(err.code) ? err.code : "unknown";
      emitOpError(this.opts.onOpTelemetry, DAEMON_CLONE_LIFECYCLE_EVENT, "clone_ctl", target, code);
      throw err;
    }
  }

  createClone(
    agentId: string, purpose: string, options?: CreateCloneOptions,
  ): Promise<ActiveCloneInfo & { channel: string; status: "idle" }> {
    return this.trackCloneOp("create", async () => {
      if (this.closing) throw new LocalClonesError(503, "daemon_stopping", "daemon is shutting down");
      let main = this.requireMain(agentId);
      const startEpoch = this.clearEpochs.get(agentId) ?? 0;
      const hydration = ensureMainRuntimeInHost(this.lifecycleHost, agentId, Boolean(options?.backend));
      if (hydration) {
        await hydration;
        if (this.closing || (this.clearEpochs.get(agentId) ?? 0) !== startEpoch) {
          throw this.closing
            ? new LocalClonesError(503, "daemon_stopping", "daemon is shutting down")
            : new LocalClonesError(409, "clone_cancelled", `main bot ${agentId} was stopped or removed`);
        }
        main = this.requireMain(agentId);
      }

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
        await launchCloneSession(this.lifecycleHost, agentId, record, startEpoch);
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
      armCloneGcTimer(this.lifecycleHost, agentId, record.handle);
      this.opts.onClonesChanged?.(agentId);
      const snap = this.supervisor().workloadSnapshot(cloneWorkloadId(agentId, record.handle));
      return {
        ...this.toActiveCloneInfo(record, main, snap),
        channel: LOCAL_CLONES_REF,
        status: "idle",
      };
    });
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

  syncOwnerDmThreadTitle(
    agentId: string,
    channelId: string,
    title: string,
    expectedOwnerDmRef?: string,
  ): boolean {
    return syncOwnerDmThreadTitleInHost(this.lifecycleHost, agentId, channelId, title, expectedOwnerDmRef);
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
    const main = this.requireMain(agentId);
    this.purgeExpiredDeletedClones(Date.now(), agentId);
    expireInactiveAgentClones(this.lifecycleHost, agentId);
    return this.store.listClones(agentId).map((record) => (
      this.toActiveCloneInfo(record, main, this.supervisor().workloadSnapshot(cloneWorkloadId(agentId, record.handle)))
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
    const wid = cloneWorkloadId(agentId, clean);
    this.cloneDeleteEpochs.set(key, (this.cloneDeleteEpochs.get(key) ?? 0) + 1);
    clearGcTimerInHost(this.lifecycleHost, key);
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
      clearGcTimerInHost(this.lifecycleHost, key);
      const pendingPreopen = this.inFlightPreopens.get(wid);
      const snap = this.supervisor().workloadSnapshot(wid);
      const wasActive = Boolean(pendingPreopen) || isCloneWorkloadActiveInHost(this.lifecycleHost, wid);
      const wasWorking = Boolean(snap?.working);
      if (!existing && (isSoft && this.store.getDeletedClone(agentId, clean))) {
        throw new LocalClonesError(
          404, "clone_not_found",
          `local clone ${clean} is already soft-deleted (use \`alook clone recover\` to restore)`,
        );
      }
      if (!existing && !wasActive) throw new LocalClonesError(404, "clone_not_found", `local clone ${clean} not found`);
      if (wasActive) await stopCloneWorkloadInHost(this.lifecycleHost, wid, { clearAgentConfig: true }).catch(() => {});
      if (pendingPreopen) await pendingPreopen.catch(() => {});
      const resolvedHandle = existing?.handle ?? clean;
      const stillPersisted = isSoft
        ? Boolean(this.store.getClone(agentId, resolvedHandle))
        : this.store.hasAnyPersistedClone(agentId, resolvedHandle);
      const stillActive = isCloneWorkloadActiveInHost(this.lifecycleHost, wid);
      if (!stillPersisted && !stillActive) {
        this.workloadConfigs.delete(wid);
        this.supervisor().unregisterWorkload(wid);
        for (const h of new Set([resolvedHandle, clean])) {
          this.opts.broker.revokeClone(agentId, h);
          clearCloneStateMapsInHost(this.lifecycleHost, agentId, h);
        }
        if (!isSoft) {
          cleanupCloneWorkspace(cloneWorkspaceDir(this.workspaceRootDir, agentId, resolvedHandle));
          if (this.store.listPreservedCloneHandles(agentId).length === 0) this.rmdirIfEmpty(agentId);
        }
      } else if (stillPersisted && wasActive && !stillActive) {
        armCloneGcTimer(this.lifecycleHost, agentId, clean);
      }
      if (!wasWorking || !this.opts.getSupervisor?.()) this.opts.onClonesChanged?.(agentId);
      if (ownerDmChannelIdToDelete) {
        await deleteSinglePendingOwnerDmInHost(this.lifecycleHost, agentId, ownerDmChannelIdToDelete);
        void this.drainPendingOwnerDmDeletes(agentId, ownerDmChannelIdToDelete);
      }
      return { handle: resolvedHandle, deletedAtMs: existing?.deletedAt ?? now };
    } finally {
      releaseHandle();
    }
  }

  deleteClone(
    agentId: string, handleRaw: string, options?: { preserveOwnerDm?: boolean; clearOwnerDm?: boolean },
  ): Promise<{ deleted: true; handle: string; softDeleted: true; expiresAt: string }> {
    return this.trackCloneOp("delete", async () => {
      const { handle, deletedAtMs } = await this.removeClone(agentId, handleRaw, "soft_delete", options);
      const expiresAt = new Date(deletedAtMs + Math.max(0, this.store.softDeleteTtlMs)).toISOString();
      return { deleted: true, handle, softDeleted: true, expiresAt };
    });
  }

  private async hardDeleteClone(agentId: string, handleRaw: string): Promise<{ deleted: true; handle: string }> {
    return { deleted: true, handle: (await this.removeClone(agentId, handleRaw, "hard_delete")).handle };
  }

  recoverClone(agentId: string, handleRaw: string) {
    return this.trackCloneOp("restore", () => this.recoverCloneImpl(agentId, handleRaw));
  }

  private async recoverCloneImpl(
    agentId: string, handleRaw: string,
  ): Promise<ActiveCloneInfo & { recovered: string; channel: string; status: "idle" }> {
    if (this.closing) throw new LocalClonesError(503, "daemon_stopping", "daemon is shutting down");
    const main = this.requireMain(agentId);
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
    const main = this.requireMain(agentId);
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
    const clearRecovery = () => {
      if (!options?.clearRecovery) return;
      for (const key of [...this.rateLimitRecovery.keys()]) {
        if (key.startsWith(keyPrefix)) this.rateLimitRecovery.delete(key);
      }
    };
    clearRecovery();
    await this.stopAgentCloneWorkloads(agentId, "hibernate", { skipPinned });
    clearRecovery();
    if (!this.closing) {
      for (const c of this.store.listClones(agentId)) armCloneGcTimer(this.lifecycleHost, agentId, c.handle);
    }
  }

  async wipeAgent(agentId: string): Promise<void> {
    await wipeAgentInHost(this.lifecycleHost, agentId, this.mainWakeDirty);
  }

  beginShutdown(): void {
    this.closing = true;
    if (this.softDeleteGcTimer) clearInterval(this.softDeleteGcTimer);
    this.softDeleteGcTimer = null;
    for (const c of [
      this.mainWakeDirty,
      this.rateLimitRecovery,
      this.deferredPreHandshakeSteers,
      this.inFlightSteerBatches,
      this.pendingCoalescedSteers,
      this.pendingHydrationWakes,
    ]) {
      c.clear();
    }
    clearTimerMapByPrefix(this.gcTimers);
  }

  async closeAll(): Promise<void> {
    this.beginShutdown();
    const agentIds = new Set([...this.workloadConfigs.values()].map((m) => m.agentId));
    const failures: unknown[] = [];
    if (this.ownedSupervisor) {
      try {
        await this.ownedSupervisor.stopAll();
      } catch (err) {
        failures.push(err);
      }
    } else if (this.opts.getSupervisor?.() && typeof this.opts.getSupervisor()!.stop === "function") {
      const sup = this.opts.getSupervisor()!;
      const stops = [...this.workloadConfigs.keys()].map(async (wid) => {
        try {
          await stopCloneWorkloadInHost(this.lifecycleHost, wid, { throwOnStopFailure: true });
        } finally {
          sup.unregisterWorkload?.(wid);
        }
      });
      for (const r of await Promise.allSettled(stops)) {
        if (r.status === "rejected") failures.push(r.reason);
      }
    }
    if (this.inFlightPreopens.size > 0) await Promise.allSettled([...this.inFlightPreopens.values()]);
    for (const agentId of agentIds) {
      this.opts.broker.revokeAllClones(agentId);
    }
    this.workloadConfigs.clear();
    this.store.closeAll();
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Local clone shutdown did not complete cleanly");
  }

  sendMessage(
    agentId: string,
    sender: { isMain: boolean; cloneHandle?: string },
    input: { threadSeq: number | null; text: string; attachments?: AgentAttachmentRef[]; replyToSeq?: number; ack?: string },
  ): SendResponse {
    const main = this.requireMain(agentId);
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
    const main = this.requireMain(agentId);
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
    const main = this.requireMain(agentId);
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
    wakeCloneInHost(this.lifecycleHost, agentId, cloneHandle);
  }

  async rolloverIdleSessions(
    backends: readonly BuiltinBackendId[],
    options?: RolloverBackendSessionsOptions,
  ): Promise<CloneRolloverResult> {
    if (this.closing || backends.length === 0) return { rolledOver: 0, deferred: 0, recovered: 0 };
    const res = await this.supervisor().rolloverBackendSessions(backends, { ...options, workloadKind: "clone" });
    return {
      rolledOver: res.immediate,
      deferred: res.deferred,
      recovered: this.recoverPendingRateLimitClones(backends),
    };
  }

  recoverPendingRateLimitClones(backends: readonly BuiltinBackendId[]): number {
    return recoverPendingRateLimitClonesInHost(this.lifecycleHost, backends);
  }

  private expireCloneIfDue(agentId: string, clone: LocalCloneRecord): boolean {
    if (isCloneBusyOrTransitioningInHost(this.lifecycleHost, agentId, clone.handle)) return false;
    const expiryAt = computeCloneExpiryAt(clone, this.inactivityDeleteMs, this.maxLifetimeMs);
    if (expiryAt === null || Date.now() < expiryAt) return false;
    const expire = clone.ownerDmChannelId
      ? this.deleteClone(agentId, clone.handle, { preserveOwnerDm: true })
      : this.hardDeleteClone(agentId, clone.handle);
    void expire.catch(() => {});
    return true;
  }
}
