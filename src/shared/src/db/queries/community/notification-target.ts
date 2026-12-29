import { aliasedTable, asc, eq, sql } from "drizzle-orm";
import {
  communityAttachment,
  communityMessageAttachment,
  communityChannel,
  communityMessage,
  communityServer,
} from "../../community-schema";
import { user } from "../../schema";
import { communityBotCreationRequest } from "../../bot-creation-schema";
import { communityServerSetupRequest } from "../../server-setup-schema";
import { communityBotTriggerRequest } from "../../bot-trigger-request-schema";
import { parseRawEmbedsArray } from "../../../community/decision-card";
import { ATTACHMENT_DISPLAY_MODE_STICKER } from "../../../constants/community";
import type { CommunityNotificationConversationKind } from "../../../lib/community-notification-copy";
import type { MessagePreviewInput } from "../../../lib/message-preview";
import { dedupNonEmptyIds, runBatch, runChunkedBatchDynamic } from "../../batch";
import type { Database } from "../..";

export interface PushNotificationTarget extends Pick<MessagePreviewInput, "attachments" | "approval" | "botCreation" | "serverSetup" | "botTrigger" | "systemKind" | "embeds"> {
  messageId: string;
  channelId: string;
  serverId?: string;
  seq?: number;
  authorName: string;
  content: string;
  conversationKind: CommunityNotificationConversationKind;
  serverName: string | null;
  channelName: string | null;
  parentChannelName: string | null;
}

function buildPushNotificationTargetQueries(db: Database, messageId: string) {
  const parentChannel = aliasedTable(
    communityChannel,
    "push_notification_parent_channel",
  );
  const messageQuery = db
    .select({
      messageId: sql<string>`${communityMessage.id}`.as("message_id"),
      channelId: communityMessage.channelId,
      seq: communityMessage.seq,
      authorName: sql<string>`${user.name}`.as("author_name"),
      content: communityMessage.content,
      type: sql<string | null>`${communityMessage.type}`.as("message_type"),
      requestId: sql<string | null>`${communityBotCreationRequest.id}`.as("bot_creation_request_id"),
      serverSetupRequestId: sql<string | null>`${communityServerSetupRequest.id}`.as("server_setup_request_id"),
      serverSetupSpec: sql`${communityServerSetupRequest.spec}`
        .mapWith((value): typeof communityServerSetupRequest.$inferSelect.spec | null =>
          value == null ? null : communityServerSetupRequest.spec.mapFromDriverValue(String(value)) as typeof communityServerSetupRequest.$inferSelect.spec)
        .as("server_setup_spec"),
      botTriggerRequestId: sql<string | null>`${communityBotTriggerRequest.id}`.as("bot_trigger_request_id"),
      botTriggerSpec: sql`${communityBotTriggerRequest.spec}`
        .mapWith((value): typeof communityBotTriggerRequest.$inferSelect.spec | null =>
          value == null ? null : communityBotTriggerRequest.spec.mapFromDriverValue(String(value)) as typeof communityBotTriggerRequest.$inferSelect.spec)
        .as("bot_trigger_spec"),
      friendshipId: communityMessage.friendshipId,
      embeds: communityMessage.embeds,
      channelType: sql<string>`${communityChannel.type}`.as("channel_type"),
      channelServerId: sql<string | null>`${communityChannel.serverId}`.as("channel_server_id"),
      channelName: sql<string | null>`${communityChannel.name}`.as("channel_name"),
      parentChannelId: communityChannel.parentChannelId,
      parentChannelType: sql<string | null>`${parentChannel.type}`.as("parent_channel_type"),
      parentChannelName: sql<string | null>`${parentChannel.name}`.as("parent_channel_name"),
      serverName: sql<string | null>`${communityServer.name}`.as("server_name"),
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
    .leftJoin(communityBotTriggerRequest, eq(communityBotTriggerRequest.messageId, communityMessage.id))
    .where(eq(communityMessage.id, messageId))
    .limit(1);

  const attachmentsQuery = db
    .select({
      id: communityAttachment.id,
      name: communityAttachment.filename,
      contentType: communityAttachment.contentType,
      sizeBytes: communityAttachment.size,
      displayMode: communityAttachment.displayMode,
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

function mapPushNotificationTarget(
  message: TargetMessageRow | undefined,
  attachments: TargetAttachmentRow[],
): PushNotificationTarget | null {
  if (!message) return null;
  const parsedEmbeds = parseRawEmbedsArray(message.embeds);
  return {
    messageId: message.messageId,
    channelId: message.channelId,
    ...(message.channelServerId ? { serverId: message.channelServerId } : {}),
    ...(typeof message.seq === "number" && Number.isSafeInteger(message.seq) && message.seq > 0 ? { seq: message.seq } : {}),
    authorName: message.authorName,
    content: message.content,
    conversationKind: message.channelType === "dm"
      ? "dm"
      : message.channelType === "group_dm"
        ? "group_dm"
        : message.parentChannelId
          ? (
              message.channelServerId
                ? "thread"
                : message.parentChannelType === "dm"
                  ? "dm_thread"
                  : "group_dm_thread"
            )
          : "channel",
    serverName: message.serverName,
    channelName: message.channelName,
    parentChannelName: message.parentChannelName,
    attachments: attachments.map(({ displayMode, ...rest }) =>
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

type TargetQueries = ReturnType<typeof buildPushNotificationTargetQueries>;
type TargetBatchQuery = TargetQueries["messageQuery"] | TargetQueries["attachmentsQuery"];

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
  const statements: TargetBatchQuery[] = [];
  for (const id of uniqueIds) {
    const { messageQuery, attachmentsQuery } = buildPushNotificationTargetQueries(db, id);
    statements.push(messageQuery, attachmentsQuery);
  }
  const results = await runChunkedBatchDynamic(db, statements);
  for (let i = 0; i < uniqueIds.length; i += 1) {
    const rows = (results[i * 2] ?? []) as TargetMessageRow[];
    const attachments = (results[i * 2 + 1] ?? []) as TargetAttachmentRow[];
    out.set(uniqueIds[i]!, mapPushNotificationTarget(rows[0], attachments));
  }
  return out;
}
