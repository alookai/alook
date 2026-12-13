import { eq, and, inArray, asc, isNull, isNotNull, sql } from "drizzle-orm";
import { communityChannel, communityMessage, communityMessageTag } from "../../community-schema";
import type { Database } from "../..";
import { FORUM_ARCHIVE_TAG } from "../../../constants/community";
import { compareAsciiSqliteBinary } from "../../../lib/sqlite-binary";
import { chunk, D1_MAX_IN_PARAMS } from "../chunk";
import { buildDeleteChannelPinsForChannelStatement } from "./thread-pin";

function resolvedTagChannelId(messageId: string, channelId?: string) {
  return channelId ?? sql<string>`(SELECT ${communityMessage.channelId} FROM ${communityMessage} WHERE ${communityMessage.id} = ${messageId})`;
}

// Idempotent add. UNIQUE(messageId, tag) makes re-adding the same tag a
// no-op, so `onConflictDoNothing` keeps this safe to call twice without a
// 409 round-trip (mirrors mark.ts's markMessage). When `threadId` is supplied
// and `tag === FORUM_ARCHIVE_TAG`, atomically sync `community_channel.archived`
// in the same D1 batch so archive state never drifts from the tag.
export async function addMessageTag(
  db: Database,
  data: { messageId: string; tag: string; channelId?: string; threadId?: string }
) {
  const insertTag = db
    .insert(communityMessageTag)
    .values({
      messageId: data.messageId,
      channelId: resolvedTagChannelId(data.messageId, data.channelId),
      tag: data.tag,
    })
    .onConflictDoNothing({
      target: [communityMessageTag.messageId, communityMessageTag.tag],
    });
  if (data.tag === FORUM_ARCHIVE_TAG && data.threadId) {
    const syncArchived = db
      .update(communityChannel)
      .set({ archived: 1 })
      .where(eq(communityChannel.id, data.threadId));
    const clearPins = buildDeleteChannelPinsForChannelStatement(db, data.threadId);
    await db.batch([insertTag, syncArchived, clearPins] as any);
    return;
  }
  await insertTag;
}

export async function removeMessageTag(
  db: Database,
  data: { messageId: string; tag: string; threadId?: string }
) {
  const deleteTag = db
    .delete(communityMessageTag)
    .where(
      and(
        eq(communityMessageTag.messageId, data.messageId),
        eq(communityMessageTag.tag, data.tag)
      )
    )
    .returning();
  if (data.tag === FORUM_ARCHIVE_TAG && data.threadId) {
    const syncUnarchived = db
      .update(communityChannel)
      .set({ archived: 0 })
      .where(eq(communityChannel.id, data.threadId));
    const results = (await db.batch([deleteTag, syncUnarchived] as any)) as unknown as [
      Array<typeof communityMessageTag.$inferSelect>,
      unknown,
    ];
    return results[0]?.[0] ?? null;
  }
  const [deleted] = await deleteTag;
  return deleted ?? null;
}

/** Atomically replace one message's complete tag set. The unconditional
 * delete, every wanted insert, and (when `threadId` is supplied) the
 * `community_channel.archived` sync share one D1 batch, giving concurrent PUTs
 * last-writer-wins set semantics and preventing half-replaced rows. */
export async function replaceMessageTags(
  db: Database,
  data: { messageId: string; tags: string[]; channelId?: string; threadId?: string }
) {
  const channelId = resolvedTagChannelId(data.messageId, data.channelId);
  const statements = [
    db.delete(communityMessageTag).where(eq(communityMessageTag.messageId, data.messageId)),
    ...data.tags.map((tag) =>
      db.insert(communityMessageTag).values({ messageId: data.messageId, channelId, tag })
    ),
    ...(data.threadId
      ? [
          db
            .update(communityChannel)
            .set({ archived: data.tags.includes(FORUM_ARCHIVE_TAG) ? 1 : 0 })
            .where(eq(communityChannel.id, data.threadId)),
          ...(data.tags.includes(FORUM_ARCHIVE_TAG)
            ? [buildDeleteChannelPinsForChannelStatement(db, data.threadId)]
            : []),
        ]
      : []),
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
  const [directRows, nullProbe] = await Promise.all([
    db
      .selectDistinct({ tag: communityMessageTag.tag })
      .from(communityMessageTag)
      .where(eq(communityMessageTag.channelId, channelId))
      .orderBy(asc(communityMessageTag.tag)),
    db
      .select({ tag: communityMessageTag.tag })
      .from(communityMessageTag)
      .where(isNull(communityMessageTag.channelId))
      .limit(1),
  ]);
  if (nullProbe.length === 0) {
    return directRows.map((row) => row.tag);
  }
  const threadOpenerRows = await db
    .select({ tag: communityMessageTag.tag })
    .from(communityChannel)
    .innerJoin(
      communityMessageTag,
      eq(communityMessageTag.messageId, communityChannel.parentMessageId),
    )
    .where(
      and(
        eq(communityChannel.parentChannelId, channelId),
        eq(communityChannel.type, "thread"),
        isNotNull(communityChannel.parentMessageId),
      ),
    );
  const tags = new Set<string>();
  for (const row of directRows) tags.add(row.tag);
  for (const row of threadOpenerRows) tags.add(row.tag);
  return [...tags].sort(compareAsciiSqliteBinary);
}
