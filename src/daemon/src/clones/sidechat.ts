import * as crypto from "node:crypto";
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
  onClonesChanged?: (agentId: string) => void;
  postCloneNoticeAndWake(agentId: string, handle: string, mainHandle: string, reasonText: string): Promise<void>;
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
  const updated = host.store.bindOwnerDm(agentId, handle, binding);
  if (!updated) return null;
  host.broker.updateCloneOwnerDm(agentId, updated.handle, binding.channelId, binding.channelRef);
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
  const channelRef = input.channelRef.trim().toLowerCase();
  if (!botId || !channelId || !channelRef) {
    throw new LocalClonesError(400, "invalid_sidechat_attach", "sidechat.attach requires botId, channelId, and channelRef");
  }
  const mainHandle = host.resolveMainHandle(botId);
  if (!mainHandle) throw new LocalClonesError(503, "agent_unavailable", `main bot ${botId} is not ready`);

  host.purgeAndExpire(botId);

  const alreadyBound = host.store.resolveCloneByOwnerDmChannelId(botId, channelId);
  if (alreadyBound) {
    const updated = bindCloneOwnerDmInHost(host, botId, alreadyBound.handle, { channelId, channelRef }) ?? alreadyBound;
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
    if (existing) {
      const updated = bindCloneOwnerDmInHost(host, botId, existing.handle, { channelId, channelRef }) ?? existing;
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

  const origin: CloneOrigin = input.origin ?? "owner";
  const purpose = (input.title?.trim() || "Owner sidechat").slice(0, 500);
  const created = host.store.createClone(botId, mainHandle, purpose, undefined, {
    ownerDmChannelId: channelId,
    ownerDmRef: channelRef,
    origin,
  });
  host.armGcTimer(botId, created.handle);
  host.onClonesChanged?.(botId);
  await host.postCloneNoticeAndWake(
    botId,
    created.handle,
    mainHandle,
    `Owner started a new sidechat (${channelRef}, topic: ${purpose}) bound to @${created.handle}.`,
  );
  return {
    handle: created.handle,
    cloneId: computeOpaqueCloneId(botId, created.handle),
    created: true,
    ownerDmChannelId: channelId,
    ownerDmRef: channelRef,
    origin,
  };
}

