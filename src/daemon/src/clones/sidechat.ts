import * as crypto from "node:crypto";
import { isOwnerDmSidechatRef, normalizeChannelRefOrLower } from "../credentials/bot-policy.js";
import type { CloneOrigin, CredentialBroker } from "../credentials/credential-broker.js";
import { normalizeHandle } from "./jsonl-log.js";
import { LocalClonesError, type LocalCloneRecord, type LocalClonesStore } from "./store.js";

export interface SidechatAttachInput {
  botId: string;
  channelId: string;
  channelRef: string;
  title?: string;
  cloneId?: string;
  origin?: CloneOrigin;
}

export interface SidechatAttachResult {
  handle: string;
  cloneId: string;
  created: boolean;
  ownerDmChannelId: string;
  ownerDmRef: string;
  origin: CloneOrigin;
}

export interface PendingCloudWakeNotice {
  channelId: string;
  channel: string;
  latestSeq: number;
}

export interface SidechatAttachHost {
  readonly store: LocalClonesStore;
  readonly broker: CredentialBroker;
  isClosing(): boolean;
  resolveMainHandle(agentId: string): string | null;
  resolveOwnerHandle(agentId: string): string | null;
  purgeAndExpire(agentId: string): void;
  armGcTimer(agentId: string, handle: string): void;
  recoverClone(agentId: string, handle: string): { handle: string } | Promise<{ handle: string }>;
  onClonesChanged?: (agentId: string) => void;
  postCloneNoticeAndWake(
    agentId: string,
    handle: string,
    mainHandle: string,
    reasonText: string,
  ): Promise<void>;
}

const cloneWakeKey = (agentId: string, handle: string): string =>
  `${agentId}::${normalizeHandle(handle).toLowerCase()}`;

const channelQueueKey = (botId: string, channelId: string): string =>
  `${botId.trim()}\u0000${channelId.trim()}`;

export class SidechatCoordinator {
  private readonly pendingCloudWakes = new Map<string, PendingCloudWakeNotice>();
  private readonly admittedSeqs = new Map<string, number>();
  private readonly inFlightAttaches = new Map<string, Promise<unknown>>();

  queueAttach<T>(botId: string, channelId: string, task: () => Promise<T>): Promise<T> {
    const key = channelQueueKey(botId, channelId);
    const prev = this.inFlightAttaches.get(key) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => task());
    const marker = run.then(() => undefined, () => undefined);
    this.inFlightAttaches.set(key, marker);
    void marker.finally(() => {
      if (this.inFlightAttaches.get(key) === marker) {
        this.inFlightAttaches.delete(key);
      }
    });
    return run;
  }

  async awaitPendingAttach(botId: string, channelId: string): Promise<void> {
    const key = channelQueueKey(botId, channelId);
    while (true) {
      const pending = this.inFlightAttaches.get(key);
      if (!pending) return;
      await pending;
    }
  }

  enqueueCloudWake(
    agentId: string,
    handle: string,
    notice: PendingCloudWakeNotice,
    options?: { bypassWatermark?: boolean },
  ): boolean {
    const chanKey = channelQueueKey(agentId, notice.channelId);
    if (!options?.bypassWatermark) {
      const admitted = this.admittedSeqs.get(chanKey) ?? 0;
      if (notice.latestSeq <= admitted) return false;
      this.admittedSeqs.set(chanKey, notice.latestSeq);
    }
    const key = cloneWakeKey(agentId, handle);
    const prev = this.pendingCloudWakes.get(key);
    if (!prev || notice.latestSeq >= prev.latestSeq) {
      this.pendingCloudWakes.set(key, notice);
    }
    return true;
  }

  takePendingCloudWake(agentId: string, handle: string): PendingCloudWakeNotice | null {
    const key = cloneWakeKey(agentId, handle);
    const notice = this.pendingCloudWakes.get(key) ?? null;
    if (notice) {
      this.pendingCloudWakes.delete(key);
      const chanKey = channelQueueKey(agentId, notice.channelId);
      if (notice.latestSeq > (this.admittedSeqs.get(chanKey) ?? 0)) {
        this.admittedSeqs.set(chanKey, notice.latestSeq);
      }
    }
    return notice;
  }

  restorePendingCloudWake(agentId: string, handle: string, notice: PendingCloudWakeNotice): void {
    const chanKey = channelQueueKey(agentId, notice.channelId);
    if (this.admittedSeqs.get(chanKey) === notice.latestSeq) {
      const lowered = Math.max(0, notice.latestSeq - 1);
      if (lowered === 0) this.admittedSeqs.delete(chanKey);
      else this.admittedSeqs.set(chanKey, lowered);
    }
    this.enqueueCloudWake(agentId, handle, notice, { bypassWatermark: true });
  }

  clearCloneWake(agentId: string, handle: string, channelId?: string): void {
    const key = cloneWakeKey(agentId, handle);
    const pending = this.pendingCloudWakes.get(key);
    this.pendingCloudWakes.delete(key);
    const cid = channelId ?? pending?.channelId;
    if (cid) this.admittedSeqs.delete(channelQueueKey(agentId, cid));
  }

  clearAgent(agentId: string): void {
    const wakePrefix = `${agentId}::`;
    for (const key of this.pendingCloudWakes.keys()) {
      if (key.startsWith(wakePrefix)) this.pendingCloudWakes.delete(key);
    }
    const chanPrefix = `${agentId.trim()}\u0000`;
    for (const key of this.admittedSeqs.keys()) {
      if (key.startsWith(chanPrefix)) this.admittedSeqs.delete(key);
    }
  }

  clearAll(): void {
    this.pendingCloudWakes.clear();
    this.admittedSeqs.clear();
  }
}

/**
 * Computes the opaque clone ID (`c_<16 hex>`) matching `ws-do`'s
 * `opaqueCloneId(agentId, handle)` (`SHA-256("${agentId}\u0000${handle.toLowerCase()}")`).
 */
export function computeOpaqueCloneId(agentId: string, handle: string): string {
  const clean = normalizeHandle(handle).toLowerCase();
  const hex = crypto
    .createHash("sha256")
    .update(`${agentId}\u0000${clean}`, "utf8")
    .digest()
    .subarray(0, 8)
    .toString("hex");
  return `c_${hex}`;
}

export function matchCloneRecordById(
  agentId: string,
  records: Iterable<LocalCloneRecord>,
  cloneIdOrHandle: string,
): LocalCloneRecord | null {
  const target = cloneIdOrHandle.trim();
  if (!target) return null;
  const targetLower = normalizeHandle(target).toLowerCase();
  for (const record of records) {
    if (computeOpaqueCloneId(agentId, record.handle) === target) return record;
    if (normalizeHandle(record.handle).toLowerCase() === targetLower) return record;
  }
  return null;
}

export function formatCloudSidechatWakePrompt(notice: PendingCloudWakeNotice): string {
  return [
    `You have new unread message(s) in your bound Owner Sidechat (${notice.channel}, latest #${notice.latestSeq}).`,
    "Run `$ALOOK_CLI inbox pull` to read the message(s) and reply directly in your Sidechat.",
  ].join("\n");
}

export function bindCloneOwnerDmInHost(
  host: Pick<SidechatAttachHost, "store" | "broker" | "onClonesChanged">,
  agentId: string,
  handle: string,
  binding: { channelId: string; channelRef: string; ownerHandle?: string },
): LocalCloneRecord | null {
  const cleanRef = normalizeChannelRefOrLower(binding.channelRef);
  const updated = host.store.bindOwnerDm(agentId, handle, {
    channelId: binding.channelId,
    channelRef: cleanRef,
  });
  if (!updated) return null;
  host.broker.updateCloneOwnerDm(agentId, updated.handle, binding.channelId, cleanRef, binding.ownerHandle);
  host.onClonesChanged?.(agentId);
  return updated;
}

export async function attachCloneSidechatInHost(
  host: SidechatAttachHost,
  input: SidechatAttachInput,
): Promise<SidechatAttachResult> {
  if (host.isClosing()) throw new LocalClonesError(503, "daemon_stopping", "daemon is shutting down");
  const botId = input.botId.trim();
  const channelId = input.channelId.trim();
  const channelRef = normalizeChannelRefOrLower(input.channelRef);
  if (!botId || !channelId || !channelRef) {
    throw new LocalClonesError(
      400,
      "invalid_sidechat_attach",
      "sidechat.attach requires botId, channelId, and channelRef",
    );
  }
  const mainHandle = host.resolveMainHandle(botId);
  if (!mainHandle) throw new LocalClonesError(503, "agent_unavailable", `main bot ${botId} is not ready`);
  const ownerHandle = host.resolveOwnerHandle(botId);
  if (!isOwnerDmSidechatRef(channelRef, ownerHandle)) {
    throw new LocalClonesError(
      400,
      "invalid_sidechat_attach",
      "sidechat.attach channelRef must be a DM thread with the bot owner",
    );
  }

  host.purgeAndExpire(botId);

  const toResult = (
    handle: string,
    created: boolean,
    origin: CloneOrigin,
  ): SidechatAttachResult => ({
    handle,
    cloneId: computeOpaqueCloneId(botId, handle),
    created,
    ownerDmChannelId: channelId,
    ownerDmRef: channelRef,
    origin,
  });

  const alreadyBound = host.store.resolveCloneByOwnerDmChannelId(botId, channelId);
  if (alreadyBound) {
    const updated =
      bindCloneOwnerDmInHost(host, botId, alreadyBound.handle, {
        channelId,
        channelRef,
        ownerHandle: ownerHandle ?? undefined,
      }) ?? alreadyBound;
    return toResult(updated.handle, false, updated.origin ?? "bot");
  }

  if (input.cloneId) {
    const existing = host.store.resolveCloneById(botId, input.cloneId);
    // Refuse to hijack a clone already bound to a different sidechat; leave it untouched and spawn/recover below.
    if (existing && !existing.ownerDmChannelId) {
      const updated =
        bindCloneOwnerDmInHost(host, botId, existing.handle, {
          channelId,
          channelRef,
          ownerHandle: ownerHandle ?? undefined,
        }) ?? existing;
      return toResult(updated.handle, false, updated.origin ?? "bot");
    }
  }

  const softDeleted = host.store.resolveSoftDeletedCloneByOwnerDmChannelId(botId, channelId);
  if (softDeleted) {
    try {
      await host.recoverClone(botId, softDeleted.handle);
      const recovered =
        bindCloneOwnerDmInHost(host, botId, softDeleted.handle, {
          channelId,
          channelRef,
          ownerHandle: ownerHandle ?? undefined,
        }) ?? host.store.getClone(botId, softDeleted.handle);
      if (recovered) {
        return toResult(recovered.handle, false, recovered.origin ?? "owner");
      }
    } catch {
      // If recovery fails (e.g. an override backend was uninstalled), fall through to spawn on the main backend.
    }
  }

  const origin: CloneOrigin = input.cloneId ? "owner" : (input.origin ?? "owner");
  const purpose = (input.title?.trim() || "Owner sidechat").slice(0, 500);
  const created = host.store.createClone(botId, mainHandle, purpose, undefined, {
    ownerDmChannelId: channelId,
    ownerDmRef: channelRef,
    origin,
  });
  host.armGcTimer(botId, created.handle);
  host.onClonesChanged?.(botId);
  if (origin === "owner") {
    await host.postCloneNoticeAndWake(
      botId,
      created.handle,
      mainHandle,
      `Owner started a new sidechat (${channelRef}, topic: ${purpose}) bound to @${created.handle}.`,
    );
  }
  return toResult(created.handle, true, origin);
}

export function wakeCloneForOwnerDmInHost(
  host: Pick<SidechatAttachHost, "store" | "broker" | "isClosing" | "resolveOwnerHandle" | "onClonesChanged"> & {
    readonly sidechat: SidechatCoordinator;
    wakeClone(agentId: string, handle: string): void;
    onCloudSidechatWakeAdmitted?: (agentId: string, channelId: string, channelRef: string) => void;
  },
  agentId: string,
  channelId: string,
  notice: { channel: string; latestSeq: number },
): boolean {
  if (host.isClosing()) return false;
  const clone = host.store.resolveCloneByOwnerDmChannelId(agentId, channelId);
  if (!clone) return false;
  const nextRef = normalizeChannelRefOrLower(notice.channel);
  const ownerHandle = host.resolveOwnerHandle(agentId);
  if (nextRef && nextRef !== clone.ownerDmRef && isOwnerDmSidechatRef(nextRef, ownerHandle)) {
    bindCloneOwnerDmInHost(host, agentId, clone.handle, {
      channelId,
      channelRef: nextRef,
      ...(ownerHandle ? { ownerHandle } : {}),
    });
  }
  const effectiveChannel = nextRef || notice.channel;
  const admitted = host.sidechat.enqueueCloudWake(agentId, clone.handle, {
    channelId,
    channel: effectiveChannel,
    latestSeq: notice.latestSeq,
  });
  if (!admitted) return true;
  host.onCloudSidechatWakeAdmitted?.(agentId, channelId, effectiveChannel);
  host.store.touchCloneActivity(agentId, clone.handle);
  host.wakeClone(agentId, clone.handle);
  return true;
}
