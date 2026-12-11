import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { makeRuntimeConfig, resolveModelConfig } from "@alook/shared";
import { formatHandle } from "@alook/shared/lib/discriminator";
import type { CredentialBroker, VoucherRegistration } from "../credentials/credential-broker.js";
import type { DaemonBot } from "../daemon/daemon-types.js";
import type { Logger } from "../logger.js";
import type { HostLaunchContext } from "../manager/host-context.js";
import {
  isActivelyWorking,
  type AgentProcessManager,
  type SessionFactory,
} from "../manager/index.js";
import type { AgentMsg } from "../manager/manager-policy.js";
import {
  LOCAL_CLONES_REF,
  type ChannelMemberResult,
  type Message,
  type Page,
  type SendResponse,
} from "../server/contract.js";
import { formatAgentMessage } from "../util/agent-message.js";
import { buildCloneSystemPrompt } from "./prompt.js";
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
  prepareCloneWorkspace,
  type CloneManagedSession,
  type CloneSessionEvent,
} from "./workspace.js";

export {
  adaptDaemonSessionForClone,
  buildBotHostConfig,
  type CloneManagedSession,
  type CloneSessionEvent,
};

export interface OpenCloneSessionInput {
  agentId: string;
  clone: LocalCloneRecord;
  voucher: VoucherRegistration;
  parentHandle: string;
  workingDirectory: string;
  standingPrompt: string;
}

export interface MainAgentCloneContext {
  handle: string;
  name: string;
  runnerKey: string;
  capabilities?: readonly string[];
  online: boolean;
  status?: { emoji?: string; text?: string };
  workingDirectory: string;
  hostConfig?: HostLaunchContext["config"];
}

export interface LocalCloneRuntimeOptions {
  stateDir: string;
  broker: CredentialBroker;
  storeOptions?: LocalClonesStoreOptions;
  resolveMainAgent: (agentId: string) => MainAgentCloneContext | null;
  openSession: (input: OpenCloneSessionInput) => Promise<CloneManagedSession>;
  deliverToMain: (agentId: string, message: AgentMsg) => boolean | void | Promise<boolean | void>;
  onCloneActivityChange?: (cloneKey: string, working: boolean) => void;
  onError?: (agentId: string, cloneHandle: string, error: unknown) => void;
  sendRetryBaseMs?: number;
  maxConsecutiveSendFailures?: number;
  idleTimeoutMs?: number;
  stuckTurnTimeoutMs?: number;
}

const DEFAULT_SEND_RETRY_BASE_MS = 250;
const DEFAULT_MAX_CONSECUTIVE_SEND_FAILURES = 3;
const DEFAULT_CLONE_IDLE_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_CLONE_STUCK_TURN_TIMEOUT_MS = 10 * 60_000;

function entryKey(agentId: string, handle: string): string {
  return `${agentId}::${normalizeHandle(handle).toLowerCase()}`;
}

function formatLocalUnreadPrompt(
  messages: readonly Message[],
  hasMore: boolean,
  ackBeaconId: string | null,
): string {
  const lines = messages.map((m) => JSON.stringify(formatAgentMessage(m)));
  const beaconSuffix = ackBeaconId ? ` [ack:${ackBeaconId}]` : "";
  const header = messages.length === 1
    ? `You have 1 new unread message${beaconSuffix}:`
    : `You have ${messages.length} new unread messages${beaconSuffix}:`;
  const priorityDirective =
    "If any unread message addresses you, pause your current work immediately to reply and help first, then resume.";
  const parts = [header, "", lines.join("\n")];
  if (ackBeaconId) {
    parts.push(
      "",
      hasMore
        ? `${priorityDirective} More unread remain. Run \`inbox pull --ack ${ackBeaconId}\` to ack and fetch the rest.`
        : `If any unread message addresses you, pause your current work immediately to reply (passing \`--ack ${ackBeaconId}\` on \`message send\`) and help first, then resume. Otherwise run \`inbox pull --ack ${ackBeaconId}\`.`,
    );
  } else if (hasMore) {
    parts.push("", `${priorityDirective} More unread remain. Run \`inbox pull\` to read the rest.`);
  } else {
    parts.push("", priorityDirective);
  }
  return parts.join("\n");
}

interface ActiveCloneEntry {
  agentId: string;
  handle: string;
  session: CloneManagedSession;
  ephemeralWorkDir: string;
  unsubscribe: () => void;
  busy: boolean;
  turnStartedForCurrentSend: boolean;
  dirty: boolean;
  stopping: boolean;
  flushGen: number;
  consecutiveSendFailures: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  stuckTurnTimer: ReturnType<typeof setTimeout> | null;
  pendingCommit: (() => void) | null;
}

interface InFlightCloneStart {
  cancelled: boolean;
  pendingWake: boolean;
  done: Promise<void>;
}

export class LocalCloneRuntime {
  readonly store: LocalClonesStore;
  private readonly workspaceRootDir: string;
  private readonly entries = new Map<string, ActiveCloneEntry>();
  private readonly inFlightStarts = new Map<string, InFlightCloneStart>();
  private readonly inFlightStops = new Map<string, Set<Promise<void>>>();
  private readonly clearEpochs = new Map<string, number>();
  private readonly sendRetryBaseMs: number;
  private readonly maxConsecutiveSendFailures: number;
  private readonly idleTimeoutMs: number;
  private readonly stuckTurnTimeoutMs: number;
  private closing = false;

  constructor(private readonly opts: LocalCloneRuntimeOptions) {
    this.store = new LocalClonesStore(opts.stateDir, opts.storeOptions);
    this.workspaceRootDir = path.join(opts.stateDir, "workspaces");
    this.sendRetryBaseMs = opts.sendRetryBaseMs ?? DEFAULT_SEND_RETRY_BASE_MS;
    this.maxConsecutiveSendFailures = opts.maxConsecutiveSendFailures ?? DEFAULT_MAX_CONSECUTIVE_SEND_FAILURES;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_CLONE_IDLE_TIMEOUT_MS;
    this.stuckTurnTimeoutMs = opts.stuckTurnTimeoutMs ?? DEFAULT_CLONE_STUCK_TURN_TIMEOUT_MS;
    // Ephemeral clone workspaces never survive daemon restarts; make 0o555 dirs writable first.
    cleanupCloneWorkspace(this.workspaceRootDir);
  }

  activeCloneCount(): number {
    return this.entries.size + this.inFlightStarts.size;
  }

  private clearTimers(entry: ActiveCloneEntry): void {
    if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
    if (entry.stuckTurnTimer) { clearTimeout(entry.stuckTurnTimer); entry.stuckTurnTimer = null; }
  }

  private armIdleTimer(entry: ActiveCloneEntry): void {
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
    if (this.idleTimeoutMs <= 0 || entry.stopping || entry.busy) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.stopping || entry.busy || entry.dirty) return;
      void this.terminateCloneWithNotice(
        entry.agentId,
        entry.handle,
        `Local clone @${entry.handle} stopped after idle timeout.`,
      );
    }, this.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  private armStuckTurnTimer(entry: ActiveCloneEntry): void {
    if (entry.stuckTurnTimer) { clearTimeout(entry.stuckTurnTimer); entry.stuckTurnTimer = null; }
    if (this.stuckTurnTimeoutMs <= 0 || entry.stopping) return;
    entry.stuckTurnTimer = setTimeout(() => {
      entry.stuckTurnTimer = null;
      if (entry.stopping || !entry.busy) return;
      void this.terminateCloneWithNotice(
        entry.agentId,
        entry.handle,
        `Local clone @${entry.handle} timed out during a turn and was stopped.`,
      );
    }, this.stuckTurnTimeoutMs);
    entry.stuckTurnTimer.unref?.();
  }

  private setCloneWorking(entry: ActiveCloneEntry, working: boolean): void {
    this.store.setCloneStatus(entry.agentId, entry.handle, working ? "working" : "idle");
    this.opts.onCloneActivityChange?.(`clone:${entry.agentId}:${entry.handle}`, working);
  }

  private async terminateCloneWithNotice(agentId: string, handle: string, reasonText: string): Promise<void> {
    const epoch = this.clearEpochs.get(agentId) ?? 0;
    try {
      await this.deleteClone(agentId, handle);
    } catch (err) {
      // Clone was already deleted concurrently (explicit delete / bot stop / reset) — do not emit spurious notice.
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

    const startEpoch = this.clearEpochs.get(agentId) ?? 0;
    const record = this.store.createClone(agentId, main.handle, purpose);
    const key = entryKey(agentId, record.handle);
    let voucher: VoucherRegistration | null = null;
    let ephemeralWorkDir: string | null = null;

    let resolveDone!: () => void;
    const inFlight: InFlightCloneStart = {
      cancelled: false,
      pendingWake: false,
      done: new Promise<void>((r) => { resolveDone = r; }),
    };
    this.inFlightStarts.set(key, inFlight);

    try {
      voucher = this.opts.broker.mintClone(agentId, record.handle, main.runnerKey, main.capabilities);
      ephemeralWorkDir = prepareCloneWorkspace(
        this.workspaceRootDir,
        agentId,
        record.handle,
        main.workingDirectory,
      );
      const standingPrompt = buildCloneSystemPrompt({
        cloneHandle: record.handle,
        parentHandle: main.handle,
        purpose: record.purpose,
        hostConfig: {
          ...main.hostConfig,
          agentHandle: `@${record.handle}`,
        },
      });

      const session = await this.opts.openSession({
        agentId,
        clone: record,
        voucher,
        parentHandle: main.handle,
        workingDirectory: ephemeralWorkDir,
        standingPrompt,
      });

      if (inFlight.cancelled || this.closing || (this.clearEpochs.get(agentId) ?? 0) !== startEpoch) {
        await session.close().catch(() => {});
        throw new LocalClonesError(409, "clone_cancelled", `local clone ${record.handle} was cancelled`);
      }

      const entry: ActiveCloneEntry = {
        agentId,
        handle: record.handle,
        session,
        ephemeralWorkDir,
        unsubscribe: () => {},
        busy: false,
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
      // Register entry BEFORE subscribing to session events (prevents synchronous-close leaks).
      this.entries.set(key, entry);
      entry.unsubscribe = session.onEvent((event) => this.handleCloneEvent(entry, event));
      this.armIdleTimer(entry);

      if (inFlight.pendingWake) {
        this.wakeClone(agentId, record.handle);
      }
      return {
        handle: record.handle,
        purpose: record.purpose,
        channel: LOCAL_CLONES_REF,
        status: "idle",
        createdAt: record.createdAt,
      };
    } catch (err) {
      this.entries.delete(key);
      if (voucher) this.opts.broker.revoke(voucher.voucher);
      this.store.deleteClone(agentId, record.handle);
      cleanupCloneWorkspace(ephemeralWorkDir);
      throw err;
    } finally {
      if (this.inFlightStarts.get(key) === inFlight) this.inFlightStarts.delete(key);
      resolveDone();
    }
  }

  async deleteClone(agentId: string, handleRaw: string): Promise<{ deleted: true; handle: string }> {
    const clean = normalizeHandle(handleRaw);
    if (!clean) throw new LocalClonesError(400, "invalid_handle", "clone handle is required");
    const key = entryKey(agentId, clean);
    const inFlight = this.inFlightStarts.get(key);
    const cancelledInFlight = Boolean(inFlight);
    if (inFlight) {
      inFlight.cancelled = true;
      await inFlight.done.catch(() => {});
    }
    const existing = this.store.deleteClone(agentId, clean);
    const entry = this.entries.get(key);
    if (entry) {
      await this.stopEntry(entry);
    }
    this.opts.broker.revokeClone(agentId, clean);
    if (!existing && !entry && !cancelledInFlight) {
      throw new LocalClonesError(404, "clone_not_found", `local clone ${clean} not found`);
    }
    return { deleted: true, handle: existing?.handle ?? entry?.handle ?? clean };
  }

  async deleteAllClones(agentId: string): Promise<void> {
    this.clearEpochs.set(agentId, (this.clearEpochs.get(agentId) ?? 0) + 1);
    // Synchronously snapshot & tear down ONLY pre-teardown clones BEFORE any `await`,
    // so post-reset clones created while awaiting cannot be killed or have vouchers revoked.
    this.store.clearActiveClones(agentId);
    this.opts.broker.revokeAllClones(agentId);

    const active = [...this.entries.values()].filter((e) => e.agentId === agentId);
    const stopPromises = active.map((entry) => this.stopEntry(entry));
    const existingStops = [...(this.inFlightStops.get(agentId) ?? [])];

    const pendingStarts: Promise<void>[] = [];
    for (const [key, inFlight] of this.inFlightStarts) {
      if (key.startsWith(`${agentId}::`)) {
        inFlight.cancelled = true;
        pendingStarts.push(inFlight.done.catch(() => {}));
      }
    }

    await Promise.allSettled([...pendingStarts, ...stopPromises, ...existingStops]);
  }

  async wipeAgent(agentId: string): Promise<void> {
    await this.deleteAllClones(agentId);
    this.store.wipeAgent(agentId);
  }

  async closeAll(): Promise<void> {
    this.closing = true;
    const agentIds = new Set<string>();
    for (const entry of this.entries.values()) agentIds.add(entry.agentId);
    for (const inFlight of this.inFlightStarts.values()) inFlight.cancelled = true;
    const pendingStarts = [...this.inFlightStarts.values()].map((i) => i.done.catch(() => {}));
    const all = [...this.entries.values()];
    const stopPromises = all.map((entry) => this.stopEntry(entry));
    const existingStops: Promise<void>[] = [];
    for (const set of this.inFlightStops.values()) {
      for (const p of set) existingStops.push(p);
    }
    await Promise.allSettled([...pendingStarts, ...stopPromises, ...existingStops]);
    for (const agentId of agentIds) {
      this.opts.broker.revokeAllClones(agentId);
    }
    this.store.closeAll();
    cleanupCloneWorkspace(this.workspaceRootDir);
  }

  sendMessage(
    agentId: string,
    sender: { isMain: boolean; cloneHandle?: string },
    input: { threadSeq: number | null; text: string; replyToSeq?: number; ack?: string },
  ): SendResponse {
    const main = this.opts.resolveMainAgent(agentId);
    if (!main) throw new LocalClonesError(503, "agent_unavailable", `main bot ${agentId} is not ready`);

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
      // If `--ack` was already consumed above, advise plain `alook inbox pull` so
      // the caller does not replay the deleted local beacon (which would miss local lookup).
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
    const members = this.store.listMembers(agentId, main);
    return {
      visibility: "private",
      members,
      hasMore: false,
    };
  }

  wakeClone(agentId: string, cloneHandle: string): void {
    const key = entryKey(agentId, cloneHandle);
    const entry = this.entries.get(key);
    if (!entry) {
      const inFlight = this.inFlightStarts.get(key);
      if (inFlight && !inFlight.cancelled) inFlight.pendingWake = true;
      return;
    }
    if (entry.stopping) return;
    entry.dirty = true;
    if (!entry.busy) {
      void this.flushEntry(entry);
    }
  }

  private stopEntry(entry: ActiveCloneEntry): Promise<void> {
    const key = entryKey(entry.agentId, entry.handle);
    entry.stopping = true;
    entry.flushGen += 1;
    entry.pendingCommit = null;
    this.clearTimers(entry);
    this.entries.delete(key);
    this.store.deleteClone(entry.agentId, entry.handle);
    this.opts.broker.revokeClone(entry.agentId, entry.handle);
    try { entry.unsubscribe(); } catch { /* ignore */ }
    this.opts.onCloneActivityChange?.(`clone:${entry.agentId}:${entry.handle}`, false);
    const stopPromise = Promise.resolve().then(async () => {
      try {
        await entry.session.close();
      } catch {
        // ignore close errors
      } finally {
        cleanupCloneWorkspace(entry.ephemeralWorkDir);
      }
    });
    let agentStops = this.inFlightStops.get(entry.agentId);
    if (!agentStops) {
      agentStops = new Set();
      this.inFlightStops.set(entry.agentId, agentStops);
    }
    agentStops.add(stopPromise);
    void stopPromise.finally(() => {
      const set = this.inFlightStops.get(entry.agentId);
      if (!set) return;
      set.delete(stopPromise);
      if (set.size === 0) this.inFlightStops.delete(entry.agentId);
    });
    return stopPromise;
  }

  private scheduleRetry(entry: ActiveCloneEntry): void {
    if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
    entry.dirty = true;
    const delay = this.sendRetryBaseMs * 2 ** (entry.consecutiveSendFailures - 1);
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      if (!entry.stopping && !entry.busy && entry.dirty) void this.flushEntry(entry);
    }, delay);
    entry.retryTimer.unref?.();
  }

  private handleCloneEvent(entry: ActiveCloneEntry, event: CloneSessionEvent): void {
    if (entry.stopping) return;
    switch (event.type) {
      case "turn_started": {
        if (!entry.busy) return;
        entry.turnStartedForCurrentSend = true;
        entry.consecutiveSendFailures = 0;
        const commit = entry.pendingCommit;
        entry.pendingCommit = null;
        commit?.();
        this.armStuckTurnTimer(entry);
        return;
      }
      case "turn_activity": {
        if (entry.busy) this.armStuckTurnTimer(entry);
        return;
      }
      case "turn_completed": {
        if (!entry.busy) return;
        if (entry.stuckTurnTimer) { clearTimeout(entry.stuckTurnTimer); entry.stuckTurnTimer = null; }
        // Fallback commit for fake/test sessions that skip `turn_started`.
        entry.consecutiveSendFailures = 0;
        const commit = entry.pendingCommit;
        entry.pendingCommit = null;
        commit?.();
        entry.busy = false;
        entry.turnStartedForCurrentSend = false;
        this.setCloneWorking(entry, false);
        if (entry.dirty) {
          void this.flushEntry(entry);
        } else {
          this.armIdleTimer(entry);
        }
        return;
      }
      case "turn_failed": {
        if (!entry.busy) return;
        if (entry.stuckTurnTimer) { clearTimeout(entry.stuckTurnTimer); entry.stuckTurnTimer = null; }
        // Bump flushGen so an in-flight `flushEntry` catch cannot double-count the same failure.
        entry.flushGen += 1;
        const failedBeforeStart = !entry.turnStartedForCurrentSend;
        entry.pendingCommit = null;
        entry.busy = false;
        entry.turnStartedForCurrentSend = false;
        this.setCloneWorking(entry, false);
        this.opts.onError?.(entry.agentId, entry.handle, new Error(event.reason));
        if (failedBeforeStart) {
          // Command was returned/failed before turn started — keep unread messages and retry.
          entry.consecutiveSendFailures += 1;
          if (entry.consecutiveSendFailures >= this.maxConsecutiveSendFailures) {
            void this.terminateCloneWithNotice(
              entry.agentId,
              entry.handle,
              `Local clone @${entry.handle} failed repeatedly (${event.reason}) and was stopped.`,
            );
            return;
          }
          this.scheduleRetry(entry);
          return;
        }
        // Mid-turn failure after turn_started: notify main bot so it does not hang silently until idle timeout.
        if (!this.closing) {
          const main = this.opts.resolveMainAgent(entry.agentId);
          if (main) {
            this.store.appendSystemNotice(
              entry.agentId,
              main.handle,
              null,
              `Local clone @${entry.handle} hit a mid-turn error (${event.reason}) and is now idle.`,
            );
            this.wakeMainBot(entry.agentId, main.handle);
          }
        }
        if (entry.dirty) void this.flushEntry(entry);
        else this.armIdleTimer(entry);
        return;
      }
      case "session_closed": {
        void this.terminateCloneWithNotice(
          entry.agentId,
          entry.handle,
          `Local clone @${entry.handle} exited unexpectedly (${event.reason}).`,
        );
        return;
      }
    }
  }

  private async flushEntry(entry: ActiveCloneEntry): Promise<void> {
    if (entry.stopping || entry.busy) return;
    if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
    if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }

    const pulled = this.store.issueUnreadBatch(entry.agentId, entry.handle, { isMain: false, max: 20 });
    if (pulled.messages.length === 0) {
      entry.dirty = false;
      this.armIdleTimer(entry);
      return;
    }

    const gen = ++entry.flushGen;
    entry.dirty = pulled.hasMore;
    entry.busy = true;
    entry.turnStartedForCurrentSend = false;
    entry.pendingCommit = pulled.commitDelivery;
    this.setCloneWorking(entry, true);
    this.armStuckTurnTimer(entry);

    const text = formatLocalUnreadPrompt(pulled.messages, pulled.hasMore, pulled.ackBeaconId);

    try {
      await entry.session.send({ text });
      if (entry.stopping || entry.flushGen !== gen) return;
    } catch (err) {
      if (entry.stopping || entry.flushGen !== gen) return;
      if (entry.stuckTurnTimer) { clearTimeout(entry.stuckTurnTimer); entry.stuckTurnTimer = null; }
      entry.pendingCommit = null;
      entry.busy = false;
      entry.turnStartedForCurrentSend = false;
      this.setCloneWorking(entry, false);
      this.opts.onError?.(entry.agentId, entry.handle, err);

      const fatal = Boolean((err as { fatal?: unknown })?.fatal);
      entry.consecutiveSendFailures += 1;
      if (fatal || entry.consecutiveSendFailures >= this.maxConsecutiveSendFailures) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.terminateCloneWithNotice(
          entry.agentId,
          entry.handle,
          `Local clone @${entry.handle} could not accept work (${msg}) and was stopped.`,
        );
        return;
      }
      this.scheduleRetry(entry);
    }
  }
}

export interface CreateDaemonLocalClonesRuntimeDeps {
  stateRootDir: string;
  broker: CredentialBroker;
  capabilities: string[];
  agentCliPath: string | undefined;
  workdirFor: (agentId: string) => string;
  daemonSessionFactory: SessionFactory;
  getBot: (agentId: string) => Omit<DaemonBot, "id"> | undefined;
  getEnrolledKey: (agentId: string) => string | undefined;
  deliverLocalMessage: (agentId: string, message: AgentMsg) => Promise<boolean>;
  getManager: () => AgentProcessManager | null;
  onCloneActivityChange?: (cloneKey: string, working: boolean) => void;
  log: Logger;
}

export function createDaemonLocalCloneRuntime(deps: CreateDaemonLocalClonesRuntimeDeps): {
  runtime: LocalCloneRuntime;
  setProxyUrl: (url: string) => void;
} {
  let proxyUrlRef = "";

  const runtime = new LocalCloneRuntime({
    stateDir: path.join(deps.stateRootDir, "local-clones"),
    broker: deps.broker,
    resolveMainAgent: (agentId) => {
      const botMeta = deps.getBot(agentId);
      const runnerKey = deps.getEnrolledKey(agentId);
      if (!botMeta || !runnerKey) return null;
      const agentState = deps.getManager()?.snapshot().agents[agentId];
      const working = agentState ? isActivelyWorking(agentState) : false;
      return {
        handle: formatHandle(botMeta.name, botMeta.discriminator),
        name: botMeta.name,
        runnerKey,
        capabilities: deps.capabilities,
        online: true,
        status: working ? { emoji: "🛠️", text: "Working" } : { emoji: "🧠", text: "Main" },
        workingDirectory: deps.workdirFor(agentId),
        hostConfig: buildBotHostConfig(botMeta),
      };
    },
    openSession: async ({ agentId, clone, voucher, workingDirectory, standingPrompt }) => {
      const botMeta = deps.getBot(agentId);
      const runnerKey = deps.getEnrolledKey(agentId);
      const manager = deps.getManager();
      const liveRuntimeConfig = manager?.agentRuntimeConfig(agentId);
      const fallbackBackend = manager?.agentBackendId(agentId);
      const activeRuntime = liveRuntimeConfig
        ?? (fallbackBackend
          ? makeRuntimeConfig({
              runtime: fallbackBackend,
              model: resolveModelConfig(manager?.agentCurrentModel(agentId) ?? null),
            })
          : botMeta?.runtime
            ? makeRuntimeConfig({
                runtime: botMeta.runtime,
                model: resolveModelConfig(botMeta.modelName ?? null),
                reasoningEffort: botMeta.reasoningEffort ?? undefined,
                runtimeConfigRevision: botMeta.runtimeConfigRevision,
              })
            : undefined);
      if (!activeRuntime || !runnerKey) {
        throw new Error(`runtime unavailable for local clone ${clone.handle}`);
      }
      const ctx: HostLaunchContext = {
        agentId,
        launchId: voucher.launchId,
        workingDirectory,
        standingPrompt,
        prompt: "",
        agentCliPath: deps.agentCliPath,
        credentialProxy: {
          broker: deps.broker,
          proxyUrl: proxyUrlRef,
          runnerKey,
          capabilities: voucher.capabilities,
          preMintedVoucher: voucher,
        },
        config: {
          ...buildBotHostConfig(botMeta, `@${clone.handle}`),
          runtimeConfig: activeRuntime,
        },
      };
      const session = await deps.daemonSessionFactory({
        agentId,
        ctx,
        runtimeConfig: activeRuntime,
      });
      return adaptDaemonSessionForClone(session);
    },
    deliverToMain: (agentId, message) => {
      const manager = deps.getManager();
      if (manager?.snapshot().agents[agentId]) {
        try {
          const dispatched = manager.deliver(agentId, message);
          return dispatched || Boolean(manager.snapshot().agents[agentId]?.inbox.some((m) => m.id === message.id));
        } catch (err) {
          deps.log.warn("local clone main wake delivery failed", {
            agentId,
            error: err instanceof Error ? err.message : String(err),
          });
          return false;
        }
      }
      return deps.deliverLocalMessage(agentId, message).then((delivered) => delivered === true, (err) => {
        deps.log.warn("local clone main wake delivery failed", {
          agentId,
          error: err instanceof Error ? err.message : String(err),
        });
        return false;
      });
    },
    onCloneActivityChange: deps.onCloneActivityChange,
    onError: (agentId, cloneHandle, error) => {
      deps.log.warn("local clone error", {
        agentId,
        cloneHandle,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  });

  return {
    runtime,
    setProxyUrl: (url: string) => {
      proxyUrlRef = url;
    },
  };
}
