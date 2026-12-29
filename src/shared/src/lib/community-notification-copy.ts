import { MESSAGE_PREVIEW_LENGTH } from "../constants/community";
import { messagePreviewText, type MessagePreviewInput } from "./message-preview";
import {
  NOTIFICATION_TITLE_MAX_GRAPHEMES,
  sanitizeNotificationText,
  stripNotificationMentionDiscriminators,
  truncateNotificationText,
} from "./notification-preview";

export type CommunityNotificationConversationKind =
  | "dm"
  | "dm_thread"
  | "group_dm"
  | "group_dm_thread"
  | "channel"
  | "thread";

export interface CommunityNotificationCopyInput extends MessagePreviewInput {
  conversationKind: CommunityNotificationConversationKind;
  authorName: string | null;
  content: string;
  serverName?: string | null;
  channelName?: string | null;
  parentChannelName?: string | null;
}

export interface CommunityNotificationCopy {
  title: string;
  body: string;
}

function displayName(value: string | null | undefined, fallback: string): string {
  return sanitizeNotificationText(value ?? "") || fallback;
}

function normalizeDirectThreadTopic(topic: string | null | undefined): string {
  const clean = sanitizeNotificationText(topic ?? "");
  return /^(new chat|sidechat)$/i.test(clean) ? "" : clean;
}

function formatNotificationBody(text: string): string {
  return truncateNotificationText(
    sanitizeNotificationText(text),
    MESSAGE_PREVIEW_LENGTH,
    MESSAGE_PREVIEW_LENGTH,
  );
}

function formatNotificationTitle(text: string): string {
  return truncateNotificationText(
    sanitizeNotificationText(text),
    NOTIFICATION_TITLE_MAX_GRAPHEMES,
  );
}

export function buildCommunityNotificationCopy(
  input: CommunityNotificationCopyInput,
): CommunityNotificationCopy {
  const authorName = displayName(input.authorName, "Alook");
  const rawPreview = messagePreviewText(input, { forNotification: true });
  const preview = sanitizeNotificationText(
    stripNotificationMentionDiscriminators(rawPreview),
  ) || "New message";

  if (input.conversationKind === "dm") {
    return {
      title: formatNotificationTitle(authorName),
      body: formatNotificationBody(preview),
    };
  }

  if (input.conversationKind === "dm_thread") {
    const topic = normalizeDirectThreadTopic(input.channelName);
    return {
      title: formatNotificationTitle(topic ? `${authorName} · ${topic}` : authorName),
      body: formatNotificationBody(preview),
    };
  }

  if (input.conversationKind === "group_dm") {
    return {
      title: formatNotificationTitle(displayName(input.channelName, "Group chat")),
      body: formatNotificationBody(`${authorName}: ${preview}`),
    };
  }

  if (input.conversationKind === "group_dm_thread") {
    const parent = displayName(input.parentChannelName, "Group chat");
    const thread = displayName(input.channelName, "Thread");
    return {
      title: formatNotificationTitle(`${parent} · ${thread}`),
      body: formatNotificationBody(`${authorName}: ${preview}`),
    };
  }

  const serverName = displayName(input.serverName, "Server");
  const rawTitle = input.conversationKind === "thread"
    ? `${serverName} · #${displayName(input.parentChannelName, "Channel")} · ${displayName(input.channelName, "Thread")}`
    : `${serverName} · #${displayName(input.channelName, "Channel")}`;

  return {
    title: formatNotificationTitle(rawTitle),
    body: formatNotificationBody(`${authorName}: ${preview}`),
  };
}
