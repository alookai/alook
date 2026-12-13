import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BuiltinBackendId } from "@alook/agent-driver";
import {
  MAX_AGENT_CLONE_PURPOSE_CHARS,
  MAX_AGENT_CLONE_SNAPSHOTS,
  type HostAgentCloneSnapshot,
} from "@alook/shared";
import type { CredentialBroker, VoucherRegistration } from "../credentials/credential-broker.js";
import type { HostLaunchContext } from "../manager/host-context.js";
import type { AgentMsg } from "../manager/manager-policy.js";
import {
  LOCAL_CLONES_REF,
  type ChannelMemberResult,
  type Message,
  type Page,
  type SendResponse,
} from "../server/contract.js";
import { buildCloneSystemPrompt, formatLocalUnreadPrompt } from "./prompt.js";
import {
  armEntryIdleTimer,
  clearEntryTimers,
  flushCloneEntry,
  handleCloneSessionEvent,
  type ActiveCloneEntry,
  type CloneEventHost,
} from "./runtime-events.js";
import {
  LocalClonesError,
  LocalClonesStore,
  normalizeHandle,
  type LocalCloneRecord,
  type LocalClonesStoreOptions,
} from "./store.js";
import {
  adaptDaemonSessionForClone,
  buildBotHostConfig,
  cleanupCloneWorkspace,
  cloneAgentWorkspaceDir,
  cloneWorkspaceDir,
  isResetRequiredError,
  prepareCloneWorkspace,
  pruneOrphanCloneWorkspaces,
  type CloneActivityChangeEvent,
  type CloneManagedSession,
  type CloneProviderQuotaEvent,
  type CloneSessionEvent,
  type CloneTokenUsageEvent,
} from "./workspace.js";

export {
  adaptDaemonSessionForClone,
  buildBotHostConfig,
  type CloneActivityChangeEvent,
  type CloneManagedSession,
  type CloneProviderQuotaEvent,
  type CloneSessionEvent,
  type CloneTokenUsageEvent,
};

export interface OpenCloneSessionInput {
  agentId: string;
  clone: LocalCloneRecord;
  voucher: VoucherRegistration;
  parentHandle: string;
  workingDirectory: string;
  standingPrompt: string;
  resumeSessionId?: string;
}

export interface MainAgentCloneContext {
  handle: string;
  name: string;
  runnerKey: string;
  capabilities?: readonly string[];
  online: boolean;
  status?: { emoji?: string; text?: string };
  workingDirectory: string;
  backendId?: string;
  hostConfig?: HostLaunchContext["config"];
}

export interface LocalCloneRuntimeOptions {
  stateDir: string;
  broker: CredentialBroker;
  storeOptions?: LocalClonesStoreOptions;
  resolveMainAgent: (agentId: string) => MainAgentCloneContext | null;
  openSession: (input: OpenCloneSessionInput) => Promise<CloneManagedSession>;
  deliverToMain: (agentId: string, message: AgentMsg) => boolean | void | Promise<boolean | void>;
  onCloneActivityChange?: (clone: CloneActivityChangeEvent, working: boolean) => void;
  onClonesChanged?: (agentId: string) => void;
  onCloneTokenUsage?: (info: CloneTokenUsageEvent) => void;
  onCloneProviderQuota?: (info: CloneProviderQuotaEvent) => void;
  onError?: (agentId: string, cloneHandle: string, error: unknown) => void;
  sendRetryBaseMs?: number;
  maxConsecutiveSendFailures?: number;
  idleTimeoutMs?: number;
  inactivityDeleteMs?: number;
  maxLifetimeMs?: number;
  stuckTurnTimeoutMs?: number;
}

const DEFAULT_SEND_RETRY_BASE_MS = 250;
const DEFAULT_MAX_CONSECUTIVE_SEND_FAILURES = 3;
const DEFAULT_CLONE_IDLE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_CLONE_INACTIVITY_DELETE_MS = 6 * 60 * 60_000;
const DEFAULT_CLONE_MAX_LIFETIME_MS = 72 * 60 * 60_000;
const DEFAULT_CLONE_STUCK_TURN_TIMEOUT_MS = 10 * 60_000;
const MAX_TIMEOUT_MS = 2_147_483_647;

function entryKey(agentId: string, handle: string): string {
  return `${agentId}::${normalizeHandle(handle).toLowerCase()}`;
}

interface InFlightCloneStart {
  cancelled: boolean;
  pendingWake: boolean;
  rewakeAfterCancel: boolean;
  done: Promise<void>;
}

export class LocalCloneRuntime {
  readonly store: LocalClonesStore;
  private readonly workspaceRootDir: string;
  private readonly entries = new Map<string, ActiveCloneEntry>();
  private readonly inFlightStarts = new Map<string, InFlightCloneStart>();
  private readonly inFlightHibernations = new Map<string, Promise<void>>();
  private readonly inFlightStops = new Map<string, Set<Promise<void>>>();
  private readonly gcTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly clearEpochs = new Map<string, number>();
  private readonly sendRetryBaseMs: number;
  private readonly maxConsecutiveSendFailures: number;
  private readonly idleTimeoutMs: number;
  private readonly inactivityDeleteMs: number;
  private readonly maxLifetimeMs: number;
  private readonly stuckTurnTimeoutMs: number;
  private readonly eventHost: CloneEventHost;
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
      onAgentLoaded: (agentId) => {
        this.expireInactiveClones(agentId);
        const surviving = this.store.listClones(agentId);
        const survivingHandles = surviving.map((c) => c.handle);
        opts.storeOptions?.onAgentLoaded?.(agentId, survivingHandles);
        pruneOrphanCloneWorkspaces(this.workspaceRootDir, agentId, survivingHandles);
        for (const clone of surviving) {
          this.armGcTimer(agentId, clone.handle);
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
      resolveMainHandle: (agentId) => this.opts.resolveMainAgent(agentId)?.handle ?? null,
      setCloneWorking: (entry, working) => this.setCloneWorking(entry, working),
      wakeMainBot: (agentId, mainHandle) => this.wakeMainBot(agentId, mainHandle),
      hibernateEntry: (entry) => this.hibernateEntry(entry),
      onCloneIdle: (entry) => this.handleCloneIdle(entry),
      onCloneModelObserved: (entry) => this.handleCloneModelObserved(entry),
      fallbackFromStaleResume: (entry) => this.fallbackFromStaleResume(entry),
      terminateCloneWithNotice: (agentId, handle, reasonText) =>
        this.terminateCloneWithNotice(agentId, handle, reasonText),
      onCloneTokenUsage: opts.onCloneTokenUsage,
      onCloneProviderQuota: opts.onCloneProviderQuota,
      onError: opts.onError,
    };
  }

  activeCloneCount(): number {
    return this.entries.size + this.inFlightStarts.size;
  }

  hasWorkingClones(agentId: string): boolean {
    for (const entry of this.entries.values()) {
      if (entry.agentId === agentId && !entry.stopping && entry.busy) return true;
    }
    return false;
  }

  workingCloneAgentIds(): string[] {
    const ids = new Set<string>();
    for (const entry of this.entries.values()) {
      if (!entry.stopping && entry.busy) ids.add(entry.agentId);
    }
    return [...ids];
  }

  loadedCloneAgentIds(): string[] {
    const ids = new Set<string>(this.store.loadedAgentIdsWithClones());
    for (const entry of this.entries.values()) {
      if (!entry.stopping) ids.add(entry.agentId);
    }
    return [...ids];
  }

  listCloneSnapshots(agentId: string): HostAgentCloneSnapshot[] {
    const records = this.store.listClones(agentId);
    if (records.length === 0) return [];
    const snapshots: HostAgentCloneSnapshot[] = records.map((record) => {
      const entry = this.entries.get(entryKey(agentId, record.handle));
      const isLive = Boolean(entry && !entry.stopping);
      const isWorking = Boolean(isLive && entry!.busy);
      const model = isLive ? (entry!.observedModel ?? entry!.configuredModel ?? null) : null;
      const workingSince = isWorking ? (entry!.workingSince ?? null) : null;
      return {
        handle: record.handle,
        purpose: record.purpose.slice(0, MAX_AGENT_CLONE_PURPOSE_CHARS),
        status: isWorking ? "working" : "idle",
        createdAt: record.createdAt,
        ...(workingSince !== null ? { workingSince } : { workingSince: null }),
        ...(model !== null ? { model } : { model: null }),
      };
    });
    snapshots.sort((a, b) => {
      if (a.status !== b.status) return a.status === "working" ? -1 : 1;
      const aTime = a.status === "working" ? (a.workingSince ?? a.createdAt) : a.createdAt;
      const bTime = b.status === "working" ? (b.workingSince ?? b.createdAt) : b.createdAt;
      const cmp = aTime.localeCompare(bTime);
      if (cmp !== 0) return cmp;
      const createdCmp = a.createdAt.localeCompare(b.createdAt);
      if (createdCmp !== 0) return createdCmp;
      return a.handle.localeCompare(b.handle);
    });
    return snapshots.slice(0, MAX_AGENT_CLONE_SNAPSHOTS);
  }

  activeBackendId(agentId: string): BuiltinBackendId | null {
    let fallback: BuiltinBackendId | null = null;
    for (const entry of this.entries.values()) {
      if (entry.agentId !== agentId || entry.stopping || !entry.backendId) continue;
      if (entry.busy) return entry.backendId;
      fallback ??= entry.backendId;
    }
    return fallback;
  }

  activeModel(agentId: string): string | null {
    let fallback: string | null = null;
    for (const entry of this.entries.values()) {
      const model = entry.observedModel ?? entry.configuredModel;
      if (entry.agentId !== agentId || entry.stopping || !model) continue;
      if (entry.busy) return model;
      fallback ??= model;
    }
    return fallback;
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
    entry.workingSince = working ? (entry.workingSince ?? new Date().toISOString()) : null;
    this.store.setCloneStatus(entry.agentId, entry.handle, working ? "working" : "idle");
    if (entry.workingReported === working) return;
    entry.workingReported = working;
    this.emitCloneActivity(entry, working);
  }

  private async terminateCloneWithNotice(agentId: string, handle: string, reasonText: string): Promise<void> {
    const epoch = this.clearEpochs.get(agentId) ?? 0;
    try {
      await this.deleteClone(agentId, handle);
    } catch (err) {
      if (err instanceof LocalClonesError && err.code === "clone_not_found") return;
      return;
    }
    if (this.closing || (this.clearEpochs.get(agentId) ?? 0) !== epoch) return;
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) return;
    this.store.appendSystemNotice(agentId, main.handle, null, reasonText);
    this.wakeMainBot(agentId, main.handle);
  }

  private wakeMainBot(agentId: string, mainHandle: string): void {
    if (this.closing) return;
    const batch = this.store.issueUnreadBatch(agentId, mainHandle, { isMain: true, max: 20 });
    if (batch.messages.length === 0) return;
    const msg: AgentMsg = {
      id: `${agentId}:local-clones:${randomUUID()}`,
      text: formatLocalUnreadPrompt(batch.messages, batch.hasMore, batch.ackBeaconId),
      includeWakeFooter: false,
    };
    let res: boolean | void | Promise<boolean | void>;
    try {
      res = this.opts.deliverToMain(agentId, msg);
    } catch (err) {
      this.opts.onError?.(agentId, mainHandle, err);
      return;
    }
    if (res && typeof (res as Promise<unknown>).then === "function") {
      void (res as Promise<boolean | void>).then((ok) => {
        if (ok !== false) batch.commitDelivery();
      }).catch((err) => {
        this.opts.onError?.(agentId, mainHandle, err);
      });
    } else if (res !== false) {
      batch.commitDelivery();
    }
  }

  private async launchCloneSession(params: {
    agentId: string;
    record: LocalCloneRecord;
    isCreate: boolean;
    initialPendingWake: boolean;
  }): Promise<void> {
    const { agentId, isCreate, initialPendingWake } = params;
    let record = params.record;
    const key = entryKey(agentId, record.handle);
    this.clearGcTimer(key);
    const startEpoch = this.clearEpochs.get(agentId) ?? 0;
    let voucher: VoucherRegistration | null = null;
    let ephemeralWorkDir: string | null = null;

    let resolveDone!: () => void;
    const inFlight: InFlightCloneStart = {
      cancelled: false,
      pendingWake: initialPendingWake,
      rewakeAfterCancel: false,
      done: new Promise<void>((r) => { resolveDone = r; }),
    };
    this.inFlightStarts.set(key, inFlight);

    try {
      if (!isCreate) {
        while (this.inFlightHibernations.has(key)) {
          await this.inFlightHibernations.get(key)!.catch(() => {});
        }
        if (inFlight.cancelled || this.closing || (this.clearEpochs.get(agentId) ?? 0) !== startEpoch) return;
        const latestRecord = this.store.getClone(agentId, record.handle);
        if (!latestRecord) return;
        record = latestRecord;
      }

      const main = this.opts.resolveMainAgent(agentId);
      if (!main) {
        if (isCreate) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
        return;
      }

      const standingPrompt = buildCloneSystemPrompt({
        cloneHandle: record.handle,
        parentHandle: main.handle,
        purpose: record.purpose,
        hostConfig: {
          ...main.hostConfig,
          agentHandle: `@${record.handle}`,
        },
      });

      let resumeSessionId = !isCreate ? record.externalSessionId : undefined;
      if (resumeSessionId && main.backendId && record.backendId !== main.backendId) {
        this.store.setCloneExternalSessionId(agentId, record.handle, null);
        record = this.store.getClone(agentId, record.handle)
          ?? { ...record, externalSessionId: undefined, backendId: undefined };
        resumeSessionId = undefined;
      }

      let session!: CloneManagedSession;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        voucher = this.opts.broker.mintClone(agentId, record.handle, main.runnerKey, main.capabilities);
        ephemeralWorkDir = prepareCloneWorkspace(
          this.workspaceRootDir,
          agentId,
          record.handle,
          main.workingDirectory,
        );
        try {
          session = await this.opts.openSession({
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
          if (voucher) { this.opts.broker.revoke(voucher.voucher); voucher = null; }
          if (isCreate) {
            cleanupCloneWorkspace(ephemeralWorkDir);
          }
          ephemeralWorkDir = null;
          if (
            !isCreate
            && attempt === 0
            && resumeSessionId
            && !inFlight.cancelled
            && !this.closing
            && (this.clearEpochs.get(agentId) ?? 0) === startEpoch
            && isResetRequiredError(openErr)
          ) {
            this.store.setCloneExternalSessionId(agentId, record.handle, null);
            record = this.store.getClone(agentId, record.handle)
              ?? { ...record, externalSessionId: undefined, backendId: undefined };
            resumeSessionId = undefined;
            continue;
          }
          throw openErr;
        }
      }

      if (
        inFlight.cancelled
        || this.closing
        || (this.clearEpochs.get(agentId) ?? 0) !== startEpoch
        || !this.store.getClone(agentId, record.handle)
      ) {
        await session.close().catch(() => {});
        if (isCreate) {
          throw new LocalClonesError(409, "clone_cancelled", `local clone ${record.handle} was cancelled`);
        }
        if (voucher) { this.opts.broker.revoke(voucher.voucher); voucher = null; }
        if (!this.closing && !this.store.getClone(agentId, record.handle)) {
          cleanupCloneWorkspace(ephemeralWorkDir);
        }
        ephemeralWorkDir = null;
        return;
      }

      const entry: ActiveCloneEntry = {
        agentId,
        handle: record.handle,
        voucher: voucher!.voucher,
        session,
        backendId: session.backendId ?? null,
        configuredModel: session.configuredModel ?? null,
        observedModel: null,
        ephemeralWorkDir: ephemeralWorkDir!,
        resumedFromSessionId: resumeSessionId ?? null,
        sessionEstablished: false,
        unsubscribe: () => {},
        busy: false,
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
      };
      this.entries.set(key, entry);
      if (this.inFlightStarts.get(key) === inFlight) this.inFlightStarts.delete(key);
      entry.unsubscribe = session.onEvent((event) => handleCloneSessionEvent(this.eventHost, entry, event));
      armEntryIdleTimer(this.eventHost, entry);

      if (inFlight.pendingWake) {
        this.wakeClone(agentId, record.handle);
      } else {
        this.armGcTimer(agentId, record.handle);
      }
    } catch (err) {
      if (voucher && this.entries.get(key)?.voucher === voucher.voucher) this.entries.delete(key);
      if (voucher) this.opts.broker.revoke(voucher.voucher);
      if (isCreate) {
        this.store.deleteClone(agentId, record.handle);
        cleanupCloneWorkspace(ephemeralWorkDir);
        throw err;
      }
      if (!this.closing && !this.store.getClone(agentId, record.handle)) {
        cleanupCloneWorkspace(ephemeralWorkDir);
      }
      this.opts.onError?.(agentId, record.handle, err);
      if (
        !inFlight.cancelled
        && !this.closing
        && (this.clearEpochs.get(agentId) ?? 0) === startEpoch
        && this.store.getClone(agentId, record.handle)
      ) {
        const main = this.opts.resolveMainAgent(agentId);
        if (main) {
          const msg = err instanceof Error ? err.message : String(err);
          this.store.appendSystemNotice(
            agentId,
            main.handle,
            null,
            `Local clone @${record.handle} failed to resume (${msg}).`,
          );
          this.wakeMainBot(agentId, main.handle);
        }
      }
    } finally {
      if (this.inFlightStarts.get(key) === inFlight) this.inFlightStarts.delete(key);
      resolveDone();
      const shouldRewake = inFlight.rewakeAfterCancel
        && !this.closing
        && !this.entries.has(key)
        && !this.inFlightStarts.has(key)
        && Boolean(this.store.getClone(agentId, record.handle));
      if (shouldRewake) {
        this.wakeClone(agentId, record.handle);
      } else if (
        !this.closing
        && !this.entries.has(key)
        && !this.inFlightStarts.has(key)
        && !this.inFlightHibernations.has(key)
        && this.store.getClone(agentId, record.handle)
      ) {
        this.armGcTimer(agentId, record.handle);
      }
    }
  }

  async createClone(agentId: string, purpose: string): Promise<{
    handle: string;
    purpose: string;
    channel: string;
    status: "idle";
    createdAt: string;
  }> {
    if (this.closing) throw new LocalClonesError(503, "daemon_stopping", "daemon is shutting down");
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);

    this.expireInactiveClones(agentId);
    const record = this.store.createClone(agentId, main.handle, purpose);
    await this.launchCloneSession({ agentId, record, isCreate: true, initialPendingWake: false });
    this.opts.onClonesChanged?.(agentId);
    return {
      handle: record.handle,
      purpose: record.purpose,
      channel: LOCAL_CLONES_REF,
      status: "idle",
      createdAt: record.createdAt,
    };
  }

  async deleteClone(agentId: string, handleRaw: string): Promise<{ deleted: true; handle: string }> {
    const clean = normalizeHandle(handleRaw);
    if (!clean) throw new LocalClonesError(400, "invalid_handle", "clone handle is required");
    const key = entryKey(agentId, clean);
    this.clearGcTimer(key);
    const releaseHandle = this.store.reserveHandle(agentId, clean);
    try {
      // Synchronously claim deletion in the store BEFORE any `await` so concurrent
      // wakeClone / sendMessage / duplicate deleteClone calls never respawn or double-delete.
      const existing = this.store.deleteClone(agentId, clean);
      this.clearGcTimer(key);
      const inFlight = this.inFlightStarts.get(key);
      const cancelledInFlight = Boolean(inFlight && !inFlight.cancelled);
      if (inFlight) {
        inFlight.cancelled = true;
        inFlight.rewakeAfterCancel = false;
      }
      const entry = this.entries.get(key);
      const wasReportedWorking = Boolean(entry?.workingReported);
      const entryStop = entry ? this.stopEntry(entry) : null;
      const pendingHibernation = this.inFlightHibernations.get(key);

      if (!existing && !entry && !cancelledInFlight) {
        throw new LocalClonesError(404, "clone_not_found", `local clone ${clean} not found`);
      }

      if (inFlight) {
        await inFlight.done.catch(() => {});
      }
      if (entryStop) {
        await entryStop.catch(() => {});
      }
      const hibernationToAwait = pendingHibernation ?? this.inFlightHibernations.get(key);
      if (hibernationToAwait) {
        await hibernationToAwait.catch(() => {});
      }
      const resolvedHandle = existing?.handle ?? entry?.handle ?? clean;
      const lateEntry = this.entries.get(key);
      if (lateEntry && !this.store.getClone(agentId, resolvedHandle)) {
        await this.stopEntry(lateEntry).catch(() => {});
      }
      if (
        !this.store.getClone(agentId, resolvedHandle)
        && !this.entries.has(key)
        && !this.inFlightStarts.has(key)
      ) {
        this.opts.broker.revokeClone(agentId, resolvedHandle);
        if (resolvedHandle.toLowerCase() !== clean.toLowerCase()) {
          this.opts.broker.revokeClone(agentId, clean);
        }
        cleanupCloneWorkspace(cloneWorkspaceDir(this.workspaceRootDir, agentId, resolvedHandle));
        try { fs.rmdirSync(cloneAgentWorkspaceDir(this.workspaceRootDir, agentId)); } catch { /* ignore */ }
      }
      if (!wasReportedWorking) {
        this.opts.onClonesChanged?.(agentId);
      }
      return { deleted: true, handle: resolvedHandle };
    } finally {
      releaseHandle();
    }
  }

  async hibernateAgentClones(agentId: string): Promise<void> {
    this.clearEpochs.set(agentId, (this.clearEpochs.get(agentId) ?? 0) + 1);
    const keyPrefix = `${agentId}::`;
    const pendingStarts: Promise<void>[] = [];
    for (const [key, inFlight] of this.inFlightStarts) {
      if (key.startsWith(keyPrefix)) {
        inFlight.cancelled = true;
        inFlight.rewakeAfterCancel = false;
        pendingStarts.push(inFlight.done.catch(() => {}));
      }
    }
    const active = [...this.entries.values()].filter((e) => e.agentId === agentId);
    const existingStops = [...(this.inFlightStops.get(agentId) ?? [])];
    const hibernatePromises = active.map((entry) => this.hibernateEntry(entry));
    await Promise.allSettled([...pendingStarts, ...hibernatePromises, ...existingStops]);
  }

  async wipeAgent(agentId: string): Promise<void> {
    this.clearEpochs.set(agentId, (this.clearEpochs.get(agentId) ?? 0) + 1);
    this.clearAgentGcTimers(agentId);
    const keyPrefix = `${agentId}::`;
    const pendingStarts: Promise<void>[] = [];
    for (const [key, inFlight] of this.inFlightStarts) {
      if (key.startsWith(keyPrefix)) {
        inFlight.cancelled = true;
        inFlight.rewakeAfterCancel = false;
        pendingStarts.push(inFlight.done.catch(() => {}));
      }
    }
    const active = [...this.entries.values()].filter((e) => e.agentId === agentId);
    const existingStops = [...(this.inFlightStops.get(agentId) ?? [])];
    const hadClones = this.store.listClones(agentId).length > 0 || active.length > 0;
    const stopPromises = active.map((entry) => this.stopEntry(entry));
    this.opts.broker.revokeAllClones(agentId);
    this.store.wipeAgent(agentId);
    await Promise.allSettled([...pendingStarts, ...stopPromises, ...existingStops]);
    this.clearAgentGcTimers(agentId);
    this.store.wipeAgent(agentId);
    cleanupCloneWorkspace(cloneAgentWorkspaceDir(this.workspaceRootDir, agentId));
    if (hadClones && !this.closing) {
      this.opts.onClonesChanged?.(agentId);
    }
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    this.clearAllGcTimers();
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
    input: { threadSeq: number | null; text: string; replyToSeq?: number; ack?: string },
  ): SendResponse {
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);
    this.expireInactiveClones(agentId);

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
      throw new LocalClonesError(
        409,
        "channel_not_aligned",
        `channel not aligned: ${alignment.unreadCount} unread message(s) in ${alignment.channel} (latest ${alignment.latestMsgRef}). Run \`alook inbox pull${ackFlag}\` and READ the new messages before deciding whether to resend, adjust, or skip your message.`,
      );
    }

    const result = this.store.appendMessage(agentId, {
      senderHandle,
      isMain: sender.isMain,
      mainHandle: main.handle,
      threadSeq: input.threadSeq,
      text: input.text,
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

  hasUnreadForMain(agentId: string): boolean {
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) return false;
    return this.store.hasUnreadForMain(agentId, main.handle);
  }

  pullInbox(
    agentId: string,
    sender: { isMain: boolean; cloneHandle?: string },
    options: { ack?: string; max?: number } = {},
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
    this.expireInactiveClones(agentId);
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
      if (!persisted) return;
      if (this.isCloneExpired(persisted)) {
        void this.deleteClone(agentId, persisted.handle).catch(() => {});
        return;
      }
      void this.launchCloneSession({
        agentId,
        record: persisted,
        isCreate: false,
        initialPendingWake: true,
      });
      return;
    }
    if (entry.stopping) return;
    if (!entry.busy) {
      const persisted = this.store.getClone(agentId, entry.handle);
      if (!persisted) return;
      if (this.isCloneExpired(persisted)) {
        void this.deleteClone(agentId, persisted.handle).catch(() => {});
        return;
      }
    }
    entry.dirty = true;
    if (!entry.busy) {
      void flushCloneEntry(this.eventHost, entry);
    }
  }

  private fallbackFromStaleResume(entry: ActiveCloneEntry): void {
    if (entry.stopping) return;
    const { agentId, handle } = entry;
    this.store.setCloneExternalSessionId(agentId, handle, null);
    void this.hibernateEntry(entry);
    if (!this.closing && this.store.getClone(agentId, handle)) {
      this.wakeClone(agentId, handle);
    }
  }

  private stopEntry(entry: ActiveCloneEntry): Promise<void> {
    return this.teardownEntry(entry, { deleteFromStore: true });
  }

  private hibernateEntry(entry: ActiveCloneEntry): Promise<void> {
    return this.teardownEntry(entry, { deleteFromStore: false });
  }

  private teardownEntry(entry: ActiveCloneEntry, opts: { deleteFromStore: boolean }): Promise<void> {
    const key = entryKey(entry.agentId, entry.handle);
    const wasReportedWorking = entry.workingReported;
    entry.stopping = true;
    entry.busy = false;
    entry.workingReported = false;
    entry.workingSince = null;
    entry.flushGen += 1;
    entry.pendingCommit = null;
    clearEntryTimers(entry);
    if (this.entries.get(key) === entry) this.entries.delete(key);
    if (opts.deleteFromStore) {
      this.store.deleteClone(entry.agentId, entry.handle);
      this.opts.broker.revokeClone(entry.agentId, entry.handle);
    } else {
      this.store.setCloneStatus(entry.agentId, entry.handle, "idle");
      this.opts.broker.revoke(entry.voucher);
    }
    if (wasReportedWorking) {
      this.opts.onCloneActivityChange?.(
        {
          agentId: entry.agentId,
          cloneHandle: entry.handle,
          cloneKey: `clone:${entry.agentId}:${entry.handle}`,
          ...(entry.backendId ? { backendId: entry.backendId } : {}),
        },
        false,
      );
    } else if (!opts.deleteFromStore && !this.closing) {
      this.opts.onClonesChanged?.(entry.agentId);
    }
    const stopPromise: Promise<void> = Promise.resolve().then(async () => {
      try {
        await entry.session.close();
      } catch {
        // ignore close errors
      } finally {
        try { entry.unsubscribe(); } catch { /* ignore */ }
        if (opts.deleteFromStore) {
          const live = this.entries.get(key);
          if (
            (!live || live === entry)
            && !this.inFlightStarts.has(key)
            && !this.store.getClone(entry.agentId, entry.handle)
          ) {
            cleanupCloneWorkspace(entry.ephemeralWorkDir);
          }
        } else if (this.inFlightHibernations.get(key) === stopPromise) {
          this.inFlightHibernations.delete(key);
          if (!this.closing) this.armGcTimer(entry.agentId, entry.handle);
        }
        const set = this.inFlightStops.get(entry.agentId);
        if (set) {
          set.delete(stopPromise);
          if (set.size === 0) this.inFlightStops.delete(entry.agentId);
        }
      }
    });
    if (!opts.deleteFromStore) {
      this.inFlightHibernations.set(key, stopPromise);
    }
    let agentStops = this.inFlightStops.get(entry.agentId);
    if (!agentStops) {
      agentStops = new Set();
      this.inFlightStops.set(entry.agentId, agentStops);
    }
    agentStops.add(stopPromise);
    return stopPromise;
  }

  private cloneExpiryAt(clone: LocalCloneRecord): number | null {
    let deadline = Number.POSITIVE_INFINITY;
    if (this.inactivityDeleteMs > 0) {
      deadline = Math.min(deadline, clone.lastSpokeAt + this.inactivityDeleteMs);
    }
    if (this.maxLifetimeMs > 0) {
      const createdMs = Date.parse(clone.createdAt);
      if (Number.isFinite(createdMs)) {
        deadline = Math.min(deadline, createdMs + this.maxLifetimeMs);
      }
    }
    return Number.isFinite(deadline) ? deadline : null;
  }

  private isCloneExpired(clone: LocalCloneRecord, now = Date.now()): boolean {
    const expiryAt = this.cloneExpiryAt(clone);
    return expiryAt !== null && now >= expiryAt;
  }

  private handleCloneIdle(entry: ActiveCloneEntry): void {
    if (this.closing || entry.stopping || entry.busy) return;
    const current = this.store.getClone(entry.agentId, entry.handle);
    if (!current) return;
    if (this.isCloneExpired(current)) {
      void this.deleteClone(entry.agentId, current.handle).catch(() => {});
      return;
    }
    this.armGcTimer(entry.agentId, current.handle);
  }

  private clearGcTimer(key: string): void {
    const timer = this.gcTimers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    this.gcTimers.delete(key);
  }

  private clearAgentGcTimers(agentId: string): void {
    const prefix = `${agentId}::`;
    for (const [key, timer] of this.gcTimers) {
      if (!key.startsWith(prefix)) continue;
      clearTimeout(timer);
      this.gcTimers.delete(key);
    }
  }

  private clearAllGcTimers(): void {
    for (const timer of this.gcTimers.values()) clearTimeout(timer);
    this.gcTimers.clear();
  }

  private armGcTimer(agentId: string, handle: string): void {
    if (this.closing) return;
    const key = entryKey(agentId, handle);
    this.clearGcTimer(key);
    const entry = this.entries.get(key);
    if (entry?.busy || this.inFlightStarts.has(key) || this.inFlightHibernations.has(key)) return;
    const current = this.store.getClone(agentId, handle);
    if (!current) return;
    const expiryAt = this.cloneExpiryAt(current);
    if (expiryAt === null) return;
    const delayMs = Math.max(0, expiryAt - Date.now());
    const safeDelayMs = Math.min(delayMs, MAX_TIMEOUT_MS);
    const timer = setTimeout(() => {
      this.gcTimers.delete(key);
      const live = this.entries.get(key);
      if (this.closing || live?.busy || this.inFlightStarts.has(key) || this.inFlightHibernations.has(key)) {
        return;
      }
      const latest = this.store.getClone(agentId, handle);
      if (!latest) return;
      const latestExpiry = this.cloneExpiryAt(latest);
      if (latestExpiry === null) return;
      if (latestExpiry - Date.now() > 0) {
        this.armGcTimer(agentId, latest.handle);
        return;
      }
      void this.deleteClone(agentId, latest.handle).catch(() => {});
    }, safeDelayMs);
    timer.unref?.();
    this.gcTimers.set(key, timer);
  }

  private expireInactiveClones(agentId: string): void {
    if (this.closing || (this.inactivityDeleteMs <= 0 && this.maxLifetimeMs <= 0)) return;
    const clones = this.store.listClones(agentId);
    if (clones.length === 0) return;
    const now = Date.now();
    let expiredAny = false;
    for (const clone of clones) {
      const key = entryKey(agentId, clone.handle);
      const entry = this.entries.get(key);
      if (entry?.busy || this.inFlightStarts.has(key) || this.inFlightHibernations.has(key)) continue;
      const expiryAt = this.cloneExpiryAt(clone);
      if (expiryAt === null || now < expiryAt) continue;
      this.clearGcTimer(key);
      if (entry) {
        void this.deleteClone(agentId, clone.handle).catch(() => {});
      } else {
        this.store.deleteClone(agentId, clone.handle);
        this.opts.broker.revokeClone(agentId, clone.handle);
        cleanupCloneWorkspace(cloneWorkspaceDir(this.workspaceRootDir, agentId, clone.handle));
      }
      expiredAny = true;
    }
    if (expiredAny) {
      if (this.store.listClones(agentId).length === 0) {
        try { fs.rmdirSync(cloneAgentWorkspaceDir(this.workspaceRootDir, agentId)); } catch { /* ignore */ }
      }
      this.opts.onClonesChanged?.(agentId);
    }
  }
}
