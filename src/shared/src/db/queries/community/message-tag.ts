import { eq, and, inArray, asc, sql } from "drizzle-orm";
import { communityMessage, communityMessageTag } from "../../community-schema";
import type { Database } from "../../index";
import { chunk, D1_MAX_IN_PARAMS } from "../_chunk";

function resolvedTagChannelId(messageId: string, channelId?: string) {
  return channelId ?? sql<string>`(SELECT ${communityMessage.channelId} FROM ${communityMessage} WHERE ${communityMessage.id} = ${messageId})`;
}

// Idempotent add. UNIQUE(messageId, tag) makes re-adding the same tag a
// no-op, so `onConflictDoNothing` keeps this safe to call twice without a
// 409 round-trip (mirrors mark.ts's markMessage).
export async function addMessageTag(
  db: Database,
  data: { messageId: string; tag: string; channelId?: string }
) {
  await db
    .insert(communityMessageTag)
    .values({
      messageId: data.messageId,
      channelId: resolvedTagChannelId(data.messageId, data.channelId),
      tag: data.tag,
    })
    .onConflictDoNothing({
      target: [communityMessageTag.messageId, communityMessageTag.tag],
    });
}

export async function removeMessageTag(
  db: Database,
  data: { messageId: string; tag: string }
) {
  const [deleted] = await db
    .delete(communityMessageTag)
    .where(
      and(
        eq(communityMessageTag.messageId, data.messageId),
        eq(communityMessageTag.tag, data.tag)
      )
    )
    .returning();
  return deleted ?? null;
}

/** Atomically replace one message's complete tag set. The unconditional
 * delete and every wanted insert share one D1 batch, giving concurrent PUTs
 * last-writer-wins set semantics and preventing half-replaced rows. */
export async function replaceMessageTags(
  db: Database,
  data: { messageId: string; tags: string[]; channelId?: string }
) {
  const channelId = resolvedTagChannelId(data.messageId, data.channelId);
  const statements = [
    db.delete(communityMessageTag).where(eq(communityMessageTag.messageId, data.messageId)),
    ...data.tags.map((tag) =>
      db.insert(communityMessageTag).values({ messageId: data.messageId, channelId, tag })
    ),
  ];
  await db.batch(statements as any);
}

// This message's own tag set, unordered (callers sort if they need a
// display order — no natural order on a tag set).
export async function listTagsForMessage(
  db: Database,
  messageId: string
): Promise<string[]> {
  const rows = await db
    .select({ tag: communityMessageTag.tag })
    .from(communityMessageTag)
    .where(eq(communityMessageTag.messageId, messageId));
  return rows.map((r) => r.tag);
}

export async function listTagsForMessages(
  db: Database,
  messageIds: string[]
): Promise<{ messageId: string; tag: string }[]> {
  if (messageIds.length === 0) return [];
  const chunks = chunk(messageIds, D1_MAX_IN_PARAMS);
  const results = await Promise.all(
    chunks.map((ids) =>
      db
        .select({ messageId: communityMessageTag.messageId, tag: communityMessageTag.tag })
        .from(communityMessageTag)
        .where(inArray(communityMessageTag.messageId, ids))
    )
  );
  return results.flat();
}

// Filter an ALREADY-RESOLVED, membership-gated message id set down to those
// carrying `tag` (the forum `?tag=` filter). `candidateMessageIds` MUST come
// from a caller that has already scoped to one channel's message set — this
// function does NOT accept a bare tag with no candidate scope, so it can
// never become a cross-channel "which channels have this tag" existence
// probe (Aigneis #646/#647 red-line).
export async function filterMessageIdsByTag(
  db: Database,
  candidateMessageIds: string[],
  tag: string
): Promise<string[]> {
  if (candidateMessageIds.length === 0) return [];
  const chunks = chunk(candidateMessageIds, D1_MAX_IN_PARAMS);
  const results = await Promise.all(
    chunks.map((ids) =>
      db
        .select({ messageId: communityMessageTag.messageId })
        .from(communityMessageTag)
        .where(and(eq(communityMessageTag.tag, tag), inArray(communityMessageTag.messageId, ids)))
    )
  );
  return results.flat().map((r) => r.messageId);
}

export async function listDistinctTagsForChannel(
  db: Database,
  channelId: string
): Promise<string[]> {
  const rows = await db
    .selectDistinct({ tag: communityMessageTag.tag })
    .from(communityMessageTag)
    .where(eq(communityMessageTag.channelId, channelId))
    .orderBy(asc(communityMessageTag.tag));
  return rows.map((row) => row.tag);
}
