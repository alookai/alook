import { aliasedTable, and, asc, eq, inArray, sql } from "drizzle-orm";
import {
  communityAttachment,
  communityMessageAttachment,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityServer,
} from "../../community-schema";
import { getChannelScopeDescriptor } from "./channel-posters";
import { user } from "../../schema";
import { communityBotCreationRequest } from "../../bot-creation-schema";
import { communityServerSetupRequest } from "../../server-setup-schema";
import { communityBotTriggerRequest } from "../../bot-trigger-request-schema";
import { canonicalCommunityUserImage } from "../../../community/actor-egress";
import { formatCanonicalRef } from "../../../community/cli-contract";
import { parseRawEmbedsArray } from "../../../community/decision-card";
import { formatHandle } from "../../../lib/discriminator";
import {
  PUSH_MEDIA_MAX_BYTES,
  SAFE_THUMBNAIL_MEDIA_EDGE_TYPES,
  normalizeMediaContentType,
} from "../../../community/media-edge";
import { isSystemMessageType } from "../../../community/message-types";
import {
  ATTACHMENT_DISPLAY_MODE_STICKER,
  MAX_GROUP_DM_MEMBERS,
  type MediaEdgeKind,
} from "../../../constants/community";
import type { CommunityNotificationConversationKind } from "../../../lib/community-notification-copy";
import type { MessagePreviewInput } from "../../../lib/message-preview";
import { dedupNonEmptyIds, runBatch } from "../../batch";
import { jsonTextSet } from "../json-set";
import type { Database } from "../..";

const MEDIA_EDGE_FILE_KEY_RE = /^attachments\/sha256\/[a-f0-9]{64}$/;
const MEDIA_EDGE_THUMB_KEY_RE = /^attachment-thumbnails\/sha256\/[a-f0-9]{64}$/;

export interface PushNotificationMediaThumb {
  attachmentId: string;
  kind: MediaEdgeKind;
  r2Key: string;
  contentType: string;
  sizeBytes: number | null;
}

export type SignableDirectReplyConversationKind = "dm" | "dm_thread" | "channel" | "thread";

export interface DirectReplySignTargetMeta {
  conversationKind: SignableDirectReplyConversationKind;
  conversationRef?: string;
  dmRecipientHandle?: string;
  threadRootSeq?: number;
}

export interface PushNotificationTarget extends Pick<MessagePreviewInput, "attachments" | "approval" | "botCreation" | "serverSetup" | "botTrigger" | "systemKind" | "embeds"> {
  messageId: string;
  channelId: string;
  createdAt?: string;
  serverId?: string;
  seq?: number;
  authorId?: string;
  authorName: string;
  authorAvatarUrl?: string;
  firstMediaThumb?: PushNotificationMediaThumb;
  canDirectReply?: boolean;
  directReplySignTarget?: DirectReplySignTargetMeta;
  /** Set only when the author is a bot with an owner; never serialized to third parties. */
  directReplyProtectedOwnerId?: string;
  content: string;
  conversationKind: CommunityNotificationConversationKind;
  serverName: string | null;
  channelName: string | null;
  parentChannelName: string | null;
}

function buildPushNotificationTargetMessageSelect(
  db: Database,
  parentChannel: ReturnType<typeof aliasedTable<typeof communityChannel>>,
) {
  return db
    .select({
      messageId: sql<string>`${communityMessage.id}`.as("message_id"),
      channelId: communityMessage.channelId,
      createdAt: communityMessage.createdAt,
      seq: communityMessage.seq,
      authorId: communityMessage.authorId,
      authorName: sql<string>`${user.name}`.as("author_name"),
      authorDiscriminator: user.discriminator,
      authorImage: sql<string | null>`${user.image}`.as("author_image"),
      authorAvatarVersion: sql<number>`${user.avatarVersion}`.as("author_avatar_version"),
      authorIsBot: user.isBot,
      authorOwnerUserId: user.ownerUserId,
      content: communityMessage.content,
      type: sql<string | null>`${communityMessage.type}`.as("message_type"),
      requestId: sql<string | null>`${communityBotCreationRequest.id}`.as("bot_creation_request_id"),
      serverSetupRequestId: sql<string | null>`${communityServerSetupRequest.id}`.as("server_setup_request_id"),
      serverSetupSpec: sql`${communityServerSetupRequest.spec}`
        .mapWith((value): typeof communityServerSetupRequest.$inferSelect.spec | null => {
          if (value == null) return null;
          return communityServerSetupRequest.spec.mapFromDriverValue(
            String(value),
          ) as typeof communityServerSetupRequest.$inferSelect.spec;
        })
        .as("server_setup_spec"),
      botTriggerRequestId: sql<string | null>`${communityBotTriggerRequest.id}`.as("bot_trigger_request_id"),
      botTriggerSpec: sql`${communityBotTriggerRequest.spec}`
        .mapWith((value): typeof communityBotTriggerRequest.$inferSelect.spec | null => {
          if (value == null) return null;
          return communityBotTriggerRequest.spec.mapFromDriverValue(
            String(value),
          ) as typeof communityBotTriggerRequest.$inferSelect.spec;
        })
        .as("bot_trigger_spec"),
      friendshipId: communityMessage.friendshipId,
      embeds: communityMessage.embeds,
      channelType: sql<string>`${communityChannel.type}`.as("channel_type"),
      channelServerId: sql<string | null>`${communityChannel.serverId}`.as("channel_server_id"),
      channelName: sql<string | null>`${communityChannel.name}`.as("channel_name"),
      parentChannelId: communityChannel.parentChannelId,
      parentChannelType: sql<string | null>`${parentChannel.type}`.as("parent_channel_type"),
      parentChannelName: sql<string | null>`${parentChannel.name}`.as("parent_channel_name"),
      parentMessageSeq: sql<number | null>`(
        select pm.seq from community_message pm where pm.id = ${communityChannel.parentMessageId} limit 1
      )`.as("parent_message_seq"),
      serverName: sql<string | null>`${communityServer.name}`.as("server_name"),
      serverDiscriminator: sql<string | null>`${communityServer.discriminator}`.as("server_discriminator"),
    })
    .from(communityMessage)
    .innerJoin(user, eq(user.id, communityMessage.authorId))
    .innerJoin(
      communityChannel,
      eq(communityChannel.id, communityMessage.channelId),
    )
    .leftJoin(
      parentChannel,
      eq(parentChannel.id, communityChannel.parentChannelId),
    )
    .leftJoin(
      communityServer,
      eq(communityServer.id, communityChannel.serverId),
    )
    .leftJoin(communityBotCreationRequest, eq(communityBotCreationRequest.messageId, communityMessage.id))
    .leftJoin(communityServerSetupRequest, eq(communityServerSetupRequest.messageId, communityMessage.id))
    .leftJoin(communityBotTriggerRequest, eq(communityBotTriggerRequest.messageId, communityMessage.id));
}

function buildPushNotificationTargetQueries(db: Database, messageId: string) {
  const parentChannel = aliasedTable(
    communityChannel,
    "push_notification_parent_channel",
  );
  const messageQuery = buildPushNotificationTargetMessageSelect(db, parentChannel)
    .where(eq(communityMessage.id, messageId))
    .limit(1);

  const attachmentsQuery = db
    .select({
      id: communityAttachment.id,
      name: communityAttachment.filename,
      contentType: communityAttachment.contentType,
      sizeBytes: communityAttachment.size,
      displayMode: communityAttachment.displayMode,
      r2Key: communityAttachment.r2Key,
      thumbnailR2Key: communityAttachment.thumbnailR2Key,
    })
    .from(communityAttachment)
    .innerJoin(communityMessageAttachment, eq(communityMessageAttachment.attachmentId, communityAttachment.id))
    .where(eq(communityMessageAttachment.messageId, messageId))
    .orderBy(
      asc(communityMessageAttachment.position),
      asc(communityAttachment.createdAt),
    );

  return { messageQuery, attachmentsQuery };
}

type TargetMessageRow = Awaited<ReturnType<typeof buildPushNotificationTargetQueries>["messageQuery"]>[number];
type TargetAttachmentRow = Awaited<ReturnType<typeof buildPushNotificationTargetQueries>["attachmentsQuery"]>[number];

function pickFirstPushMediaThumb(
  attachments: readonly TargetAttachmentRow[],
): PushNotificationMediaThumb | undefined {
  for (const att of attachments) {
    if (att.thumbnailR2Key && MEDIA_EDGE_THUMB_KEY_RE.test(att.thumbnailR2Key)) {
      return {
        attachmentId: att.id,
        kind: "thumb",
        r2Key: att.thumbnailR2Key,
        contentType: "image/jpeg",
        sizeBytes: null,
      };
    }
    const ct = normalizeMediaContentType(att.contentType);
    const fitsCap = att.sizeBytes == null || (att.sizeBytes >= 0 && att.sizeBytes <= PUSH_MEDIA_MAX_BYTES);
    if (
      MEDIA_EDGE_FILE_KEY_RE.test(att.r2Key)
      && SAFE_THUMBNAIL_MEDIA_EDGE_TYPES.has(ct)
      && fitsCap
    ) {
      return {
        attachmentId: att.id,
        kind: "file",
        r2Key: att.r2Key,
        contentType: ct,
        sizeBytes: att.sizeBytes ?? null,
      };
    }
  }
  return undefined;
}

function buildDirectReplySignTarget(
  message: TargetMessageRow,
  kind: CommunityNotificationConversationKind,
): DirectReplySignTargetMeta | undefined {
  // Opaque `group_dm` / `group_dm_thread` IDs cannot be visually bound on Android lock-screen replies.
  if (kind === "group_dm" || kind === "group_dm_thread") return undefined;
  const seq = typeof message.parentMessageSeq === "number"
    && Number.isSafeInteger(message.parentMessageSeq) && message.parentMessageSeq > 0
    ? message.parentMessageSeq : undefined;
  if (kind === "dm" || kind === "dm_thread") {
    const name = message.authorName.trim().replace(/^@+/, "");
    const disc = message.authorDiscriminator?.trim().replace(/^#+/, "");
    return name && disc && (kind !== "dm_thread" || seq)
      ? {
          conversationKind: kind, dmRecipientHandle: formatHandle(name, disc).toLowerCase(),
          ...(seq ? { threadRootSeq: seq } : {}),
        }
      : undefined;
  }
  const srvName = message.serverName?.trim();
  const srvDisc = message.serverDiscriminator?.trim();
  const chName = (kind === "thread" ? message.parentChannelName : message.channelName)?.trim();
  if (!srvName || !srvDisc || !chName || (kind === "thread" && !seq)) return undefined;
  const serverHandle = formatHandle(srvName, srvDisc);
  const conversationRef = kind === "thread"
    ? formatCanonicalRef({ type: "thread", serverHandle, parentName: chName, rootSeq: seq })
    : formatCanonicalRef({ type: "text", serverHandle, name: chName });
  return conversationRef
    ? { conversationKind: kind, conversationRef, ...(seq ? { threadRootSeq: seq } : {}) }
    : undefined;
}

function mapPushNotificationTarget(
  message: TargetMessageRow | undefined,
  attachments: TargetAttachmentRow[],
): PushNotificationTarget | null {
  if (!message) return null;
  const parsedEmbeds = parseRawEmbedsArray(message.embeds);
  // Canonical human/bot-indistinguishable avatar URL (zero Hide My Bots leakage).
  const authorAvatarUrl = canonicalCommunityUserImage(
    message.authorId,
    message.authorImage,
    message.authorAvatarVersion,
  );
  const firstMediaThumb = pickFirstPushMediaThumb(attachments);
  const canDirectReply =
    !isSystemMessageType(message.type)
    && message.channelType !== "forum"
    && !message.friendshipId
    && !message.requestId
    && !message.serverSetupRequestId
    && !message.botTriggerRequestId;
  const conversationKind: CommunityNotificationConversationKind = message.channelType === "dm" ? "dm"
    : message.channelType === "group_dm" ? "group_dm"
      : !message.parentChannelId ? "channel"
        : message.channelServerId ? "thread"
          : message.parentChannelType === "dm" ? "dm_thread" : "group_dm_thread";
  const directReplySignTarget = canDirectReply ? buildDirectReplySignTarget(message, conversationKind) : undefined;
  const directReplyProtectedOwnerId =
    message.authorIsBot && message.authorOwnerUserId ? message.authorOwnerUserId : undefined;
  return {
    messageId: message.messageId,
    channelId: message.channelId,
    ...(message.createdAt ? { createdAt: message.createdAt } : {}),
    ...(message.channelServerId ? { serverId: message.channelServerId } : {}),
    ...(typeof message.seq === "number" && Number.isSafeInteger(message.seq) && message.seq > 0 ? { seq: message.seq } : {}),
    authorId: message.authorId,
    authorName: message.authorName,
    ...(authorAvatarUrl ? { authorAvatarUrl } : {}),
    ...(firstMediaThumb ? { firstMediaThumb } : {}),
    canDirectReply,
    ...(directReplySignTarget ? { directReplySignTarget } : {}),
    ...(directReplyProtectedOwnerId ? { directReplyProtectedOwnerId } : {}),
    content: message.content,
    conversationKind,
    serverName: message.serverName,
    channelName: message.channelName,
    parentChannelName: message.parentChannelName,
    attachments: attachments.map(({ displayMode, r2Key: _r2Key, thumbnailR2Key: _thumbKey, ...rest }) =>
      displayMode === ATTACHMENT_DISPLAY_MODE_STICKER
        ? { ...rest, displayMode }
        : rest
    ),
    ...(message.friendshipId ? { approval: { friendshipId: message.friendshipId } } : {}),
    ...(message.requestId ? { botCreation: { requestId: message.requestId } } : {}),
    ...(message.serverSetupRequestId ? { serverSetup: { requestId: message.serverSetupRequestId, name: message.serverSetupSpec?.name ?? "" } } : {}),
    ...(message.botTriggerRequestId ? { botTrigger: { requestId: message.botTriggerRequestId, targetName: message.botTriggerSpec?.targetName ?? "", action: message.botTriggerSpec?.action ?? "create" } } : {}),
    ...(message.type === "thread_created" ? { systemKind: "thread" as const } : {}),
    ...(parsedEmbeds ? { embeds: parsedEmbeds } : {}),
  };
}

export async function getPushNotificationTarget(
  db: Database,
  messageId: string,
): Promise<PushNotificationTarget | null> {
  const { messageQuery, attachmentsQuery } = buildPushNotificationTargetQueries(db, messageId);
  const [rows, attachments] = await runBatch(db, [messageQuery, attachmentsQuery]);
  return mapPushNotificationTarget(rows[0], attachments);
}

export async function getPushNotificationTargetsByIds(
  db: Database,
  messageIds: readonly string[],
): Promise<Map<string, PushNotificationTarget | null>> {
  const uniqueIds = dedupNonEmptyIds(messageIds);
  const out = new Map<string, PushNotificationTarget | null>();
  if (uniqueIds.length === 0) return out;
  if (uniqueIds.length === 1) {
    const only = uniqueIds[0]!;
    out.set(only, await getPushNotificationTarget(db, only));
    return out;
  }
  const parentChannel = aliasedTable(
    communityChannel,
    "push_notification_parent_channel",
  );
  const messagesQuery = buildPushNotificationTargetMessageSelect(db, parentChannel)
    .where(inArray(communityMessage.id, jsonTextSet(db, uniqueIds)));
  const attachmentsQuery = db
    .select({
      messageId: sql<string>`${communityMessageAttachment.messageId}`.as("attachment_message_id"),
      position: communityMessageAttachment.position,
      createdAt: sql<string>`${communityAttachment.createdAt}`.as("attachment_created_at"),
      id: communityAttachment.id,
      name: communityAttachment.filename,
      contentType: communityAttachment.contentType,
      sizeBytes: communityAttachment.size,
      displayMode: communityAttachment.displayMode,
      r2Key: communityAttachment.r2Key,
      thumbnailR2Key: communityAttachment.thumbnailR2Key,
    })
    .from(communityMessageAttachment)
    .innerJoin(
      communityAttachment,
      eq(communityAttachment.id, communityMessageAttachment.attachmentId),
    )
    .where(inArray(communityMessageAttachment.messageId, jsonTextSet(db, uniqueIds)));
  const [messageRows, attachmentRows] = await runBatch(db, [messagesQuery, attachmentsQuery]);

  const messageById = new Map<string, TargetMessageRow>();
  for (const row of messageRows) {
    if (!messageById.has(row.messageId)) messageById.set(row.messageId, row);
  }
  const attachmentsByMessageId = new Map<string, Array<(typeof attachmentRows)[number]>>();
  for (const row of attachmentRows) {
    let list = attachmentsByMessageId.get(row.messageId);
    if (!list) {
      list = [];
      attachmentsByMessageId.set(row.messageId, list);
    }
    list.push(row);
  }
  for (const list of attachmentsByMessageId.values()) {
    if (list.length > 1) {
      list.sort((a, b) =>
        a.position - b.position || (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0));
    }
  }
  for (const id of uniqueIds) {
    const rawAttachments = attachmentsByMessageId.get(id);
    const attachments: TargetAttachmentRow[] = rawAttachments
      ? rawAttachments.map(({ messageId: _m, position: _p, createdAt: _c, ...rest }) => rest)
      : [];
    out.set(id, mapPushNotificationTarget(messageById.get(id), attachments));
  }
  return out;
}

export async function isOwnedBotDmChannel(
  db: Database,
  channelId: string,
  ownerUserId: string,
): Promise<boolean> {
  const scope = await getChannelScopeDescriptor(db, channelId);
  if (!scope || (scope.anchorType !== "dm" && scope.anchorType !== "group_dm")) return false;
  const rows = await db
    .select({
      userId: communityChannelMember.userId,
      isBot: user.isBot,
      ownerUserId: user.ownerUserId,
    })
    .from(communityChannelMember)
    .innerJoin(user, eq(user.id, communityChannelMember.userId))
    .where(
      and(
        eq(communityChannelMember.channelId, scope.anchorId),
        eq(communityChannelMember.relation, "access"),
      ),
    )
    .limit(MAX_GROUP_DM_MEMBERS + 1);
  if (rows.length > MAX_GROUP_DM_MEMBERS) return false;
  const hasOwner = rows.some((r) => r.userId === ownerUserId);
  const hasOwnedBot = rows.some((r) => r.isBot && r.ownerUserId === ownerUserId);
  if (!hasOwner || !hasOwnedBot) return false;
  return rows.every((r) => r.userId === ownerUserId || (r.isBot && r.ownerUserId === ownerUserId));
}
