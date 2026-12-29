import { projectCommunityResourceProfile } from "../../../community/actor-egress";
import type { CommunityResourceProfile } from "../../../community/resources";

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
    /not null constraint failed: community_channel\.last_seq/i.test(message) ||
    (/unique constraint failed/i.test(message) &&
      ((message.includes("community_message.channel_id") && message.includes("community_message.seq")) ||
        message.includes("uq_community_message_channel_seq")))
  );
}

export function isMessageClientNonceConflict(error: unknown): boolean {
  return errorChainMessages(error).some((message) =>
    /unique constraint failed/i.test(message) &&
    ((message.includes("community_message.author_id") && message.includes("community_message.client_nonce")) ||
      message.includes("uq_message_author_client_nonce"))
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
    resourceProfile: projectCommunityResourceProfile({
      id: author.id,
      name: author.name,
      discriminator: author.discriminator,
      image: author.image,
      avatarVersion: author.avatarVersion,
      isBot: author.isBot,
      revealBot: author.isBot,
      ownerUserId: author.ownerUserId,
      includeOwnerForAll: true,
      aboutMe: author.aboutMe,
      bannerColor: author.bannerColor,
      statusEmoji: author.statusEmoji,
      statusText: author.statusText,
      includeProfileFields: true,
    }),
  };
}
