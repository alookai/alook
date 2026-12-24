import * as crypto from "node:crypto";
import { normalizeChannelRefOrLower } from "../credentials/bot-policy.js";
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

const attachQueueKey = (botId: string, channelId: string): string =>
  `${botId.trim()}\u0000${channelId.trim()}`;

/**
 * Coordinates per-(botId, channelId) sidechat attach serialization and pending
 * cloud wake notices outside `LocalCloneRuntime` to keep runtime lean and race-free.
 */
export class SidechatCoordinator {
  private readonly pendingCloudWakes = new Map<string, PendingCloudWakeNotice>();
  private readonly inFlightAttaches = new Map<string, Promise<unknown>>();

  queueAttach<T>(botId: string, channelId: string, task: () => Promise<T>): Promise<T> {
    const key = attachQueueKey(botId, channelId);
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
    const pending = this.inFlightAttaches.get(attachQueueKey(botId, channelId));
    if (pending) await pending;
  }

  enqueueCloudWake(agentId: string, handle: string, notice: PendingCloudWakeNotice): void {
    const key = cloneWakeKey(agentId, handle);
    const prev = this.pendingCloudWakes.get(key);
    if (!prev || notice.latestSeq >= prev.latestSeq) {
      this.pendingCloudWakes.set(key, notice);
    }
  }

  takePendingCloudWake(agentId: string, handle: string): PendingCloudWakeNotice | null {
    const key = cloneWakeKey(agentId, handle);
    const notice = this.pendingCloudWakes.get(key) ?? null;
    if (notice) this.pendingCloudWakes.delete(key);
    return notice;
  }

  restorePendingCloudWake(agentId: string, handle: string, notice: PendingCloudWakeNotice): void {
    this.enqueueCloudWake(agentId, handle, notice);
  }

  clearCloneWake(agentId: string, handle: string): void {
    this.pendingCloudWakes.delete(cloneWakeKey(agentId, handle));
  }

  clearAgent(agentId: string): void {
    const prefix = `${agentId}::`;
    for (const key of this.pendingCloudWakes.keys()) {
      if (key.startsWith(prefix)) this.pendingCloudWakes.delete(key);
    }
  }

  clearAll(): void {
    this.pendingCloudWakes.clear();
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
  binding: { channelId: string; channelRef: string },
): LocalCloneRecord | null {
  const cleanRef = normalizeChannelRefOrLower(binding.channelRef);
  const updated = host.store.bindOwnerDm(agentId, handle, {
    channelId: binding.channelId,
    channelRef: cleanRef,
  });
  if (!updated) return null;
  host.broker.updateCloneOwnerDm(agentId, updated.handle, binding.channelId, cleanRef);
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

  host.purgeAndExpire(botId);

  const alreadyBound = host.store.resolveCloneByOwnerDmChannelId(botId, channelId);
  if (alreadyBound) {
    const updated =
      bindCloneOwnerDmInHost(host, botId, alreadyBound.handle, { channelId, channelRef }) ?? alreadyBound;
    return {
      handle: updated.handle,
      cloneId: computeOpaqueCloneId(botId, updated.handle),
      created: false,
      ownerDmChannelId: channelId,
      ownerDmRef: channelRef,
      origin: updated.origin ?? "bot",
    };
  }

  if (input.cloneId) {
    const existing = host.store.resolveCloneById(botId, input.cloneId);
    // Refuse to hijack a clone already bound to a different sidechat; leave it untouched and spawn/recover below.
    if (existing && !existing.ownerDmChannelId) {
      const updated =
        bindCloneOwnerDmInHost(host, botId, existing.handle, { channelId, channelRef }) ?? existing;
      return {
        handle: updated.handle,
        cloneId: computeOpaqueCloneId(botId, updated.handle),
        created: false,
        ownerDmChannelId: channelId,
        ownerDmRef: channelRef,
        origin: updated.origin ?? "bot",
      };
    }
  }

  const softDeleted = host.store.resolveSoftDeletedCloneByOwnerDmChannelId(botId, channelId);
  if (softDeleted) {
    await host.recoverClone(botId, softDeleted.handle);
    const recovered =
      bindCloneOwnerDmInHost(host, botId, softDeleted.handle, { channelId, channelRef })
      ?? host.store.getClone(botId, softDeleted.handle);
    if (recovered) {
      return {
        handle: recovered.handle,
        cloneId: computeOpaqueCloneId(botId, recovered.handle),
        created: false,
        ownerDmChannelId: channelId,
        ownerDmRef: channelRef,
        origin: recovered.origin ?? "owner",
      };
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
  return {
    handle: created.handle,
    cloneId: computeOpaqueCloneId(botId, created.handle),
    created: true,
    ownerDmChannelId: channelId,
    ownerDmRef: channelRef,
    origin,
  };
}
