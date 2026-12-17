import { canonicalCommunityUserImage } from "../../../community/actor-egress";
import {
  CommunityResourceProfileSchema,
  type CommunityResourceProfile,
} from "../../../community/resources";

export type InsertedMessageAuthorProfile = {
  name: string;
  email: string;
  image: string | null;
  avatarVersion: number;
  resourceProfile: CommunityResourceProfile;
};

export type AuthorProfileQueryRow = {
  id: string;
  name: string;
  email: string;
  discriminator: string;
  image: string | null;
  avatarVersion: number;
  isBot: boolean;
  ownerUserId: string | null;
  profileUserId: string | null;
  aboutMe: string | null;
  bannerColor: string | null;
  statusEmoji: string | null;
  statusText: string | null;
};

function errorChainMessages(error: unknown): string[] {
  const messages: string[] = [];
  const visited = new Set<unknown>();
  let current = error;
  while (current && !visited.has(current)) {
    visited.add(current);
    if (current instanceof Error) {
      messages.push(current.message);
      current = current.cause;
      continue;
    }
    messages.push(String(current));
    break;
  }
  return messages;
}

export function isMessageSeqConflict(error: unknown): boolean {
  return errorChainMessages(error).some((message) =>
    /not null constraint failed: community_message_seq.next_seq/i.test(message) ||
    (/unique constraint failed/i.test(message) &&
      ((message.includes("community_message.channel_id") && message.includes("community_message.seq")) ||
        message.includes("uq_community_message_channel_seq")))
  );
}

export function isMessageAttachmentConflict(error: unknown): boolean {
  return errorChainMessages(error).some((message) =>
    /not null constraint failed: community_message.content/i.test(message)
  );
}

export function isMessagePageConflict(error: unknown): boolean {
  return errorChainMessages(error).some((message) =>
    /not null constraint failed: community_message_page\.page_id/i.test(message)
  );
}

export function parseInsertedAuthorProfile(
  rows: AuthorProfileQueryRow[] | undefined,
): InsertedMessageAuthorProfile | undefined {
  const author = rows?.[0];
  if (!author || typeof author.id !== "string" || typeof author.name !== "string") return undefined;
  return {
    name: author.name,
    email: author.email,
    image: author.image,
    avatarVersion: author.avatarVersion,
    resourceProfile: CommunityResourceProfileSchema.parse({
      id: author.id,
      name: author.name,
      discriminator: author.discriminator,
      ...(author.profileUserId !== null
        ? {
            aboutMe: author.aboutMe,
            bannerColor: author.bannerColor,
            statusEmoji: author.statusEmoji,
            statusText: author.statusText,
          }
        : {}),
      avatar: canonicalCommunityUserImage(author.id, author.image, author.avatarVersion),
      avatarVersion: author.avatarVersion,
      ...(author.isBot ? { kind: "bot" as const, ownerUserId: author.ownerUserId ?? null } : {}),
    }),
  };
}

export function parseUpdatedChannelMetrics(
  rows: unknown,
): { messageCount: number; lastMessageAt: string | null } | undefined {
  const first = Array.isArray(rows)
    ? (rows[0] as { messageCount?: unknown; lastMessageAt?: unknown } | undefined)
    : undefined;
  if (!first || typeof first.messageCount !== "number") return undefined;
  return {
    messageCount: first.messageCount,
    lastMessageAt: typeof first.lastMessageAt === "string" ? first.lastMessageAt : null,
  };
}
