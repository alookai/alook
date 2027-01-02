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

export type MessageDeliveryBatchParseResult =
  | { ok: true; batch: MessageDeliveryBatch }
  | { ok: false; reason: "invalid-contract" | "invalid-payload" | "too-many-targets" | "oversized" };

export type PreparedMessageDeliveryChunk = {
  batch: MessageDeliveryBatch;
  serializedBody: string;
};

// Role bitmask order: content(1), unreadPlain(2), unreadMention(4), unreadPassive(8),
// mention(16), joined(32), parentProjection(64).
const ROLE_BITS = [1, 2, 4, 8, 16, 32, 64] as const;

const UNREAD_PASSIVE_KEY_BYTES = utf8ByteLength(',"unreadPassiveUserIds":[]');
const PARENT_PROJ_KEYS_BYTES = utf8ByteLength(',"parentProjection":,"parentProjectionUserIds":[]');

function addUniqueValidTargets(
  ids: readonly string[],
  bit: number,
  targetOrder: string[],
  roleByUser: Map<string, number>,
): boolean {
  for (const id of ids) {
    if (!isValidCommunityUserTarget(id)) return false;
    const prev = roleByUser.get(id);
    if (prev === undefined) {
      targetOrder.push(id);
      roleByUser.set(id, bit);
    } else if ((prev & bit) !== 0) {
      return false;
    } else {
      roleByUser.set(id, prev | bit);
    }
  }
  return true;
}

function collectAndValidateDeliveryTargets(
  data: Pick<
    MessageDeliveryBatch,
    "contentUserIds" | "unreadPlainUserIds" | "unreadMentionUserIds" | "unreadPassiveUserIds"
    | "mentionUserIds" | "joinedParticipantUserIds" | "rosterRefreshUserId" | "parentProjectionUserIds"
  >,
  messageEvent: CommunityMessageCreate,
): { targetOrder: string[]; roleByUser: Map<string, number> } | null {
  const hasJoined = data.joinedParticipantUserIds !== undefined;
  if (
    hasJoined !== (data.rosterRefreshUserId !== undefined)
    || (hasJoined && (
      !isValidCommunityUserTarget(data.rosterRefreshUserId!)
      || (!messageEvent.serverId && !messageEvent.parentChannelId)
    ))
  ) {
    return null;
  }
  const targetOrder: string[] = [];
  const roleByUser = new Map<string, number>();
  const lists = [
    data.contentUserIds, data.unreadPlainUserIds, data.unreadMentionUserIds,
    data.unreadPassiveUserIds, data.mentionUserIds, data.joinedParticipantUserIds,
    data.parentProjectionUserIds,
  ];
  for (let i = 0; i < lists.length; i += 1) {
    const ids = lists[i];
    if (ids && !addUniqueValidTargets(ids, ROLE_BITS[i]!, targetOrder, roleByUser)) return null;
  }
  for (const mask of roleByUser.values()) {
    const hasContent = (mask & 1) !== 0;
    const unreadBits = ((mask & 2) ? 1 : 0) + ((mask & 4) ? 1 : 0) + ((mask & 8) ? 1 : 0);
    if (unreadBits > 1 || (unreadBits > 0 && !hasContent) || ((mask & 32) !== 0 && !hasContent)) return null;
  }
  return { targetOrder, roleByUser };
}

function parseValidatedDeliveryEvents(input: {
  messageId: string;
  messageEvent: unknown;
  parentProjection?: unknown;
  parentProjectionUserIds?: unknown;
}): { messageEvent: CommunityMessageCreate; parentProjection?: CommunityChildChannelUpdate } | null {
  const schema = communityWsEventSchemaForContract(BUSINESS_SCHEMA_VERSION);
  const message = schema.safeParse(input.messageEvent);
  if (!message.success || message.data.type !== "community:message.create") return null;
  if (message.data.message.id !== input.messageId) return null;
  let parentProjection: CommunityChildChannelUpdate | undefined;
  if (input.parentProjection !== undefined) {
    const parsed = schema.safeParse(input.parentProjection);
    if (!parsed.success || parsed.data.type !== "community:channel.child_update") return null;
    parentProjection = parsed.data;
  }
  if ((parentProjection === undefined) !== (input.parentProjectionUserIds === undefined)) return null;
  if (
    parentProjection
    && (
      parentProjection.channelId !== message.data.channelId
      || message.data.parentChannelId !== parentProjection.parentChannelId
    )
  ) {
    return null;
  }
  return { messageEvent: message.data, ...(parentProjection ? { parentProjection } : {}) };
}

export function parseMessageDeliveryBatch(
  value: unknown,
  options?: { knownByteLength?: number },
): MessageDeliveryBatchParseResult {
  const contract = typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as { communityContract?: unknown }).communityContract
    : undefined;
  if (
    typeof contract === "number"
    && Number.isInteger(contract)
    && contract > 0
    && contract !== BUSINESS_SCHEMA_VERSION
  ) {
    return { ok: false, reason: "invalid-contract" };
  }
  const outer = batchShape.safeParse(value);
  if (!outer.success) return { ok: false, reason: "invalid-payload" };
  const data = outer.data;
  const validated = parseValidatedDeliveryEvents(data);
  if (!validated) return { ok: false, reason: "invalid-payload" };
  const { messageEvent, parentProjection } = validated;

  const collected = collectAndValidateDeliveryTargets(data, messageEvent);
  if (!collected) return { ok: false, reason: "invalid-payload" };
  if (collected.targetOrder.length > MESSAGE_DELIVERY_MAX_USERS) {
    return { ok: false, reason: "too-many-targets" };
  }
  const known = options?.knownByteLength;
  const byteLength = typeof known === "number" && Number.isFinite(known) && known >= 0
    ? known
    : utf8ByteLength(JSON.stringify(value));
  if (byteLength > MESSAGE_DELIVERY_BODY_MAX_BYTES) return { ok: false, reason: "oversized" };

  return {
    ok: true,
    batch: {
      communityContract: BUSINESS_SCHEMA_VERSION,
      messageId: data.messageId,
      messageEvent,
      contentUserIds: data.contentUserIds,
      unreadPlainUserIds: data.unreadPlainUserIds,
      unreadMentionUserIds: data.unreadMentionUserIds,
      ...(data.unreadPassiveUserIds ? { unreadPassiveUserIds: data.unreadPassiveUserIds } : {}),
      mentionUserIds: data.mentionUserIds,
      ...(data.joinedParticipantUserIds
        ? { joinedParticipantUserIds: data.joinedParticipantUserIds, rosterRefreshUserId: data.rosterRefreshUserId }
        : {}),
      ...(parentProjection ? { parentProjection } : {}),
      ...(data.parentProjectionUserIds ? { parentProjectionUserIds: data.parentProjectionUserIds } : {}),
    },
  };
}

export function serializeMessageDeliveryBatch(batch: MessageDeliveryBatch): string {
  const parsed = parseMessageDeliveryBatch(batch, { knownByteLength: 0 });
  if (!parsed.ok) throw new Error(`invalid message delivery batch: ${parsed.reason}`);
  const serialized = JSON.stringify(parsed.batch);
  if (utf8ByteLength(serialized) > MESSAGE_DELIVERY_BODY_MAX_BYTES) {
    throw new Error("invalid message delivery batch: oversized");
  }
  return serialized;
}

/**
 * Validates `original` once, serializes `messageEvent` and `parentProjection` once,
 * and packs targets into chunks bounded by `maxChunkUsers` and `MESSAGE_DELIVERY_BODY_MAX_BYTES`.
 */
export function prepareMessageDeliveryChunks(
  original: MessageDeliveryBatch,
  maxChunkUsers = MESSAGE_DELIVERY_MAX_USERS,
): PreparedMessageDeliveryChunk[] {
  if (original.communityContract !== BUSINESS_SCHEMA_VERSION) {
    throw new Error("invalid message delivery batch: invalid-contract");
  }
  const effectiveMaxUsers = Number.isFinite(maxChunkUsers)
    ? Math.max(1, Math.min(Math.floor(maxChunkUsers), MESSAGE_DELIVERY_MAX_USERS))
    : MESSAGE_DELIVERY_MAX_USERS;
  if (typeof original.messageId !== "string" || original.messageId.length === 0) {
    throw new Error("invalid message delivery batch: invalid-payload");
  }

  const validated = parseValidatedDeliveryEvents(original);
  if (!validated) throw new Error("invalid message delivery batch: invalid-payload");
  const { messageEvent: validatedMessage, parentProjection: validatedParent } = validated;

  const collected = collectAndValidateDeliveryTargets(original, validatedMessage);
  if (!collected) throw new Error("invalid message delivery batch: invalid-payload");
  const { targetOrder, roleByUser } = collected;
  if (targetOrder.length === 0) return [];

  const hasJoined = original.joinedParticipantUserIds !== undefined;
  const msgIdJson = JSON.stringify(original.messageId);
  const messageEventJson = JSON.stringify(validatedMessage);
  const parentProjectionJson = validatedParent ? JSON.stringify(validatedParent) : undefined;
  const parentProjectionJsonBytes = parentProjectionJson ? utf8ByteLength(parentProjectionJson) : 0;
  const rosterRefreshJson = hasJoined ? JSON.stringify(original.rosterRefreshUserId!) : undefined;

  const prefix = `{"communityContract":${BUSINESS_SCHEMA_VERSION},"messageId":${msgIdJson},`
    + `"messageEvent":${messageEventJson},"contentUserIds":[`;
  const rosterSuffix = hasJoined ? `,"rosterRefreshUserId":${rosterRefreshJson}` : "";
  const joinedKeyPart = hasJoined ? ',"joinedParticipantUserIds":[' : "";
  const baseBytes = utf8ByteLength(prefix)
    + utf8ByteLength('],"unreadPlainUserIds":[],"unreadMentionUserIds":[],"mentionUserIds":[]')
    + (hasJoined ? utf8ByteLength(`${joinedKeyPart}]${rosterSuffix}`) : 0)
    + 1;

  const jsonByUser = new Map<string, { json: string; bytes: number }>();
  for (const userId of targetOrder) {
    const json = JSON.stringify(userId);
    jsonByUser.set(userId, { json, bytes: utf8ByteLength(json) });
  }

  const optionalKeyOverhead = [
    0, 0, 0, UNREAD_PASSIVE_KEY_BYTES, 0, 0, PARENT_PROJ_KEYS_BYTES + parentProjectionJsonBytes,
  ];
  const chunks: PreparedMessageDeliveryChunk[] = [];
  let idx = 0;
  while (idx < targetOrder.length) {
    const buckets: Array<{ ids: string[]; json: string[] }> = ROLE_BITS.map(() => ({ ids: [], json: [] }));
    let chunkBytes = baseBytes;
    let count = 0;

    while (idx < targetOrder.length && count < effectiveMaxUsers) {
      const userId = targetOrder[idx]!;
      const mask = roleByUser.get(userId)!;
      const encoded = jsonByUser.get(userId)!;
      let delta = 0;
      for (let r = 0; r < ROLE_BITS.length; r += 1) {
        if ((mask & ROLE_BITS[r]!) === 0) continue;
        const len = buckets[r]!.json.length;
        delta += encoded.bytes + (len > 0 ? 1 : optionalKeyOverhead[r]!);
      }
      if (chunkBytes + delta > MESSAGE_DELIVERY_BODY_MAX_BYTES) {
        if (count === 0) throw new Error("invalid message delivery batch: oversized");
        break;
      }
      chunkBytes += delta;
      count += 1;
      idx += 1;
      for (let r = 0; r < ROLE_BITS.length; r += 1) {
        if ((mask & ROLE_BITS[r]!) === 0) continue;
        buckets[r]!.ids.push(userId);
        buckets[r]!.json.push(encoded.json);
      }
    }

    const [content, unreadPlain, unreadMention, unreadPassive, mention, joined, parentProj] = buckets;
    const serializedBody = `${prefix}${content!.json.join(",")}`
      + `],"unreadPlainUserIds":[${unreadPlain!.json.join(",")}`
      + `],"unreadMentionUserIds":[${unreadMention!.json.join(",")}]`
      + (unreadPassive!.json.length > 0 ? `,"unreadPassiveUserIds":[${unreadPassive!.json.join(",")}]` : "")
      + `,"mentionUserIds":[${mention!.json.join(",")}]`
      + (hasJoined ? `${joinedKeyPart}${joined!.json.join(",")}]${rosterSuffix}` : "")
      + (parentProjectionJson && parentProj!.json.length > 0
        ? `,"parentProjection":${parentProjectionJson},"parentProjectionUserIds":[${parentProj!.json.join(",")}]`
        : "")
      + "}";

    chunks.push({
      batch: {
        communityContract: BUSINESS_SCHEMA_VERSION,
        messageId: original.messageId,
        messageEvent: validatedMessage,
        contentUserIds: content!.ids,
        unreadPlainUserIds: unreadPlain!.ids,
        unreadMentionUserIds: unreadMention!.ids,
        ...(unreadPassive!.ids.length > 0 ? { unreadPassiveUserIds: unreadPassive!.ids } : {}),
        mentionUserIds: mention!.ids,
        ...(hasJoined
          ? { joinedParticipantUserIds: joined!.ids, rosterRefreshUserId: original.rosterRefreshUserId! }
          : {}),
        ...(validatedParent && parentProj!.ids.length > 0
          ? { parentProjection: validatedParent, parentProjectionUserIds: parentProj!.ids }
          : {}),
      },
      serializedBody,
    });
  }

  return chunks;
}
