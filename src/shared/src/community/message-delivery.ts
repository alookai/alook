import { BUSINESS_SCHEMA_VERSION } from "../business-schema-version";
import { z } from "zod";
import {
  communityWsEventSchemaForContract,
  isValidCommunityUserTarget,
  utf8ByteLength,
} from "./ws-events";
import type {
  CommunityChildChannelUpdate,
  CommunityMessageCreate,
} from "./ws-events";

import { MESSAGE_DELIVERY_MAX_EVENTS_PER_USER } from "./contract";

export { MESSAGE_DELIVERY_MAX_EVENTS_PER_USER };
export const MESSAGE_DELIVERY_MAX_USERS = 400;
export const MESSAGE_DELIVERY_BODY_MAX_BYTES = 837_347;

export type MessageDeliveryBatch = {
  communityContract: typeof BUSINESS_SCHEMA_VERSION;
  messageId: string;
  messageEvent: CommunityMessageCreate;
  contentUserIds: string[];
  unreadPlainUserIds: string[];
  unreadMentionUserIds: string[];
  unreadPassiveUserIds?: string[];
  mentionUserIds: string[];
  joinedParticipantUserIds?: string[];
  rosterRefreshUserId?: string;
  parentProjection?: CommunityChildChannelUpdate;
  parentProjectionUserIds?: string[];
};


const target = z.string().refine(isValidCommunityUserTarget);
const targetList = z.array(target).max(MESSAGE_DELIVERY_MAX_USERS);
const batchShape = z.strictObject({
  communityContract: z.literal(BUSINESS_SCHEMA_VERSION),
  messageId: z.string().min(1),
  messageEvent: z.unknown(),
  contentUserIds: targetList,
  unreadPlainUserIds: targetList,
  unreadMentionUserIds: targetList,
  unreadPassiveUserIds: targetList.optional(),
  mentionUserIds: targetList,
  joinedParticipantUserIds: targetList.optional(),
  rosterRefreshUserId: target.optional(),
  parentProjection: z.unknown().optional(),
  parentProjectionUserIds: targetList.optional(),
  // Accepted and ignored for 1-release rolling-deploy compatibility with older API workers.
  attachmentPiiOwnerById: z.record(z.string(), z.string()).optional(),
});

function hasDuplicates(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

function isSubset(values: readonly string[], allowed: ReadonlySet<string>): boolean {
  return values.every((value) => allowed.has(value));
}

export type MessageDeliveryBatchParseResult =
  | { ok: true; batch: MessageDeliveryBatch }
  | { ok: false; reason: "invalid-contract" | "invalid-payload" | "too-many-targets" | "oversized" };

export function parseMessageDeliveryBatch(
  value: unknown,
  options?: { knownByteLength?: number },
): MessageDeliveryBatchParseResult {
  const contract = typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as { communityContract?: unknown }).communityContract
    : undefined;
  if (typeof contract === "number" && Number.isInteger(contract) && contract > 0 && contract !== BUSINESS_SCHEMA_VERSION) {
    return { ok: false, reason: "invalid-contract" };
  }
  const outer = batchShape.safeParse(value);
  if (!outer.success) return { ok: false, reason: "invalid-payload" };
  const data = outer.data;
  const schema = communityWsEventSchemaForContract(data.communityContract);
  const message = schema.safeParse(data.messageEvent);
  if (!message.success || message.data.type !== "community:message.create") {
    return { ok: false, reason: "invalid-payload" };
  }
  if (message.data.message.id !== data.messageId) {
    return { ok: false, reason: "invalid-payload" };
  }

  let parentProjection: CommunityChildChannelUpdate | undefined;
  if (data.parentProjection !== undefined) {
    const parsed = schema.safeParse(data.parentProjection);
    if (!parsed.success || parsed.data.type !== "community:channel.child_update") {
      return { ok: false, reason: "invalid-payload" };
    }
    parentProjection = parsed.data;
  }
  if ((parentProjection === undefined) !== (data.parentProjectionUserIds === undefined)) {
    return { ok: false, reason: "invalid-payload" };
  }
  if (
    parentProjection
    && (
      parentProjection.channelId !== message.data.channelId
      || message.data.parentChannelId !== parentProjection.parentChannelId
    )
  ) {
    return { ok: false, reason: "invalid-payload" };
  }

  const lists = [
    data.contentUserIds,
    data.unreadPlainUserIds,
    data.unreadMentionUserIds,
    data.unreadPassiveUserIds ?? [],
    data.mentionUserIds,
    data.parentProjectionUserIds ?? [],
  ];
  if (lists.some(hasDuplicates)) return { ok: false, reason: "invalid-payload" };
  const content = new Set(data.contentUserIds);
  if (!isSubset(data.unreadPlainUserIds, content)) return { ok: false, reason: "invalid-payload" };
  if (!isSubset(data.unreadMentionUserIds, content)) return { ok: false, reason: "invalid-payload" };
  if (data.unreadPassiveUserIds && !isSubset(data.unreadPassiveUserIds, content)) {
    return { ok: false, reason: "invalid-payload" };
  }
  const unreadMention = new Set(data.unreadMentionUserIds);
  if (data.unreadPlainUserIds.some((id) => unreadMention.has(id))) {
    return { ok: false, reason: "invalid-payload" };
  }
  if (data.unreadPassiveUserIds) {
    const unreadPlain = new Set(data.unreadPlainUserIds);
    if (data.unreadPassiveUserIds.some((id) => unreadPlain.has(id) || unreadMention.has(id))) {
      return { ok: false, reason: "invalid-payload" };
    }
  }
  if ((data.joinedParticipantUserIds === undefined) !== (data.rosterRefreshUserId === undefined)
    || (data.joinedParticipantUserIds && (hasDuplicates(data.joinedParticipantUserIds)
      || !isSubset(data.joinedParticipantUserIds, content)
      || (!message.data.serverId && !message.data.parentChannelId)))) return { ok: false, reason: "invalid-payload" };
  const allTargets = new Set(lists.flat());
  if (allTargets.size > MESSAGE_DELIVERY_MAX_USERS) {
    return { ok: false, reason: "too-many-targets" };
  }
  const known = options?.knownByteLength;
  const byteLength = typeof known === "number" && Number.isFinite(known) && known >= 0
    ? known
    : utf8ByteLength(JSON.stringify(value));
  if (byteLength > MESSAGE_DELIVERY_BODY_MAX_BYTES) {
    return { ok: false, reason: "oversized" };
  }

  return {
    ok: true,
    batch: {
      communityContract: BUSINESS_SCHEMA_VERSION,
      messageId: data.messageId,
      messageEvent: message.data,
      contentUserIds: data.contentUserIds,
      unreadPlainUserIds: data.unreadPlainUserIds,
      unreadMentionUserIds: data.unreadMentionUserIds,
      ...(data.unreadPassiveUserIds ? { unreadPassiveUserIds: data.unreadPassiveUserIds } : {}),
      mentionUserIds: data.mentionUserIds,
      ...(data.joinedParticipantUserIds ? { joinedParticipantUserIds: data.joinedParticipantUserIds, rosterRefreshUserId: data.rosterRefreshUserId } : {}),
      ...(parentProjection ? { parentProjection } : {}),
      ...(data.parentProjectionUserIds
        ? { parentProjectionUserIds: data.parentProjectionUserIds }
        : {}),
    },
  };
}

export function serializeMessageDeliveryBatch(batch: MessageDeliveryBatch): string {
  const parsed = parseMessageDeliveryBatch(batch);
  if (!parsed.ok) throw new Error(`invalid message delivery batch: ${parsed.reason}`);
  return JSON.stringify(parsed.batch);
}
