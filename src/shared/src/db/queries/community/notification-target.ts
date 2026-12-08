import { aliasedTable, asc, eq } from "drizzle-orm";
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
import type { MessagePreviewInput } from "../../../lib/message-preview";
import type { Database } from "../..";

export interface PushNotificationTarget extends Pick<MessagePreviewInput, "attachments" | "approval" | "botCreation" | "serverSetup" | "botTrigger" | "systemKind" | "embeds"> {
  messageId: string;
  channelId: string;
  seq?: number;
  authorName: string;
  content: string;
  conversationKind: "dm" | "group_dm" | "channel" | "thread";
  serverName: string | null;
  channelName: string | null;
  parentChannelName: string | null;
}

export async function getPushNotificationTarget(
  db: Database,
  messageId: string,
): Promise<PushNotificationTarget | null> {
  const parentChannel = aliasedTable(
    communityChannel,
    "push_notification_parent_channel",
  );
  const rows = await db
    .select({
      messageId: communityMessage.id,
      channelId: communityMessage.channelId,
      seq: communityMessage.seq,
      authorName: user.name,
      content: communityMessage.content,
      type: communityMessage.type,
      requestId: communityBotCreationRequest.id,
      serverSetupRequestId: communityServerSetupRequest.id,
      serverSetupSpec: communityServerSetupRequest.spec,
      botTriggerRequestId: communityBotTriggerRequest.id,
      botTriggerSpec: communityBotTriggerRequest.spec,
      friendshipId: communityMessage.friendshipId,
      embeds: communityMessage.embeds,
      channelType: communityChannel.type,
      channelName: communityChannel.name,
      parentChannelId: communityChannel.parentChannelId,
      parentChannelName: parentChannel.name,
      serverName: communityServer.name,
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
  const message = rows[0];
  if (!message) return null;

  const attachments = await db
    .select({ id: communityAttachment.id, name: communityAttachment.filename, contentType: communityAttachment.contentType, sizeBytes: communityAttachment.size })
    .from(communityAttachment)
    .innerJoin(communityMessageAttachment, eq(communityMessageAttachment.attachmentId, communityAttachment.id))
    .where(eq(communityMessageAttachment.messageId, messageId))
    .orderBy(
      asc(communityMessageAttachment.position),
      asc(communityAttachment.createdAt),
    );

  const parsedEmbeds = parseRawEmbedsArray(message.embeds);

  return {
    messageId: message.messageId,
    channelId: message.channelId,
    ...(typeof message.seq === "number" && Number.isSafeInteger(message.seq) && message.seq > 0 ? { seq: message.seq } : {}),
    authorName: message.authorName,
    content: message.content,
    conversationKind: message.channelType === "dm"
      ? "dm"
      : message.channelType === "group_dm"
        ? "group_dm"
        : message.parentChannelId
          ? "thread"
          : "channel",
    serverName: message.serverName,
    channelName: message.channelName,
    parentChannelName: message.parentChannelName,
    attachments,
    ...(message.friendshipId ? { approval: { friendshipId: message.friendshipId } } : {}),
    ...(message.requestId ? { botCreation: { requestId: message.requestId } } : {}),
    ...(message.serverSetupRequestId ? { serverSetup: { requestId: message.serverSetupRequestId, name: message.serverSetupSpec?.name ?? "" } } : {}),
    ...(message.botTriggerRequestId ? { botTrigger: { requestId: message.botTriggerRequestId, targetName: message.botTriggerSpec?.targetName ?? "", action: message.botTriggerSpec?.action ?? "create" } } : {}),
    ...(message.type === "thread_created" ? { systemKind: "thread" as const } : {}),
    ...(parsedEmbeds ? { embeds: parsedEmbeds } : {}),
  };
}
