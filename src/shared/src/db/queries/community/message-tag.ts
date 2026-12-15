import { eq, and, inArray, asc, isNull, isNotNull, sql } from "drizzle-orm";
import { communityChannel, communityMessage, communityMessageTag } from "../../community-schema";
import type { Database } from "../..";
import { runBatch, runBatchDynamic } from "../../batch";
import { FORUM_ARCHIVE_TAG } from "../../../constants/community";
import { compareAsciiSqliteBinary } from "../../../lib/sqlite-binary";
import { chunk, D1_MAX_IN_PARAMS, maxRowsPerInsert } from "../chunk";
import type { BatchItem } from "drizzle-orm/batch";
import { buildDeleteChannelPinsForChannelStatement } from "./thread-pin";

function resolvedTagChannelId(messageId: string, channelId?: string) {
  return channelId ?? sql<string>`(SELECT ${communityMessage.channelId} FROM ${communityMessage} WHERE ${communityMessage.id} = ${messageId})`;
}

function buildArchiveSyncStatements(
  db: Database,
  threadId: string | undefined,
  archived: boolean,
): BatchItem<"sqlite">[] {
  if (!threadId) return [];
  const update = db
    .update(communityChannel)
    .set({ archived: archived ? 1 : 0 })
    .where(eq(communityChannel.id, threadId));
  return archived ? [update, buildDeleteChannelPinsForChannelStatement(db, threadId)] : [update];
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
    await runBatchDynamic(db, [insertTag, ...buildArchiveSyncStatements(db, data.threadId, true)]);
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
    const results = await runBatchDynamic(db, [deleteTag, ...buildArchiveSyncStatements(db, data.threadId, false)]);
    const deleted = results[0] as Array<typeof communityMessageTag.$inferSelect> | undefined;
    return deleted?.[0] ?? null;
  }
  const [deleted] = await deleteTag;
  return deleted ?? null;
}

export async function addMessageTagsBatch(
  db: Database,
  data: { messageId: string; tags: readonly string[]; channelId?: string; threadId?: string },
): Promise<string[]> {
  const uniqueTags = [...new Set(data.tags)];
  if (uniqueTags.length === 0) return listTagsForMessage(db, data.messageId);
  const channelId = resolvedTagChannelId(data.messageId, data.channelId);
  const statements: BatchItem<"sqlite">[] = [
    ...chunk(uniqueTags, maxRowsPerInsert(3)).map((batch) =>
      db
        .insert(communityMessageTag)
        .values(batch.map((tag) => ({ messageId: data.messageId, channelId, tag })))
        .onConflictDoNothing({
          target: [communityMessageTag.messageId, communityMessageTag.tag],
        }),
    ),
    ...(uniqueTags.includes(FORUM_ARCHIVE_TAG)
      ? buildArchiveSyncStatements(db, data.threadId, true)
      : []),
    db
      .select({ tag: communityMessageTag.tag })
      .from(communityMessageTag)
      .where(eq(communityMessageTag.messageId, data.messageId)),
  ];
  const results = await runBatchDynamic(db, statements);
  return (results[results.length - 1] as Array<{ tag: string }>).map((row) => row.tag);
}

export async function removeMessageTagsBatch(
  db: Database,
  data: { messageId: string; tags: readonly string[]; threadId?: string },
): Promise<{ changed: boolean; tags: string[] }> {
  const uniqueTags = [...new Set(data.tags)];
  if (uniqueTags.length === 0) {
    return { changed: false, tags: await listTagsForMessage(db, data.messageId) };
  }
  const statements: BatchItem<"sqlite">[] = [
    db
      .delete(communityMessageTag)
      .where(
        and(
          eq(communityMessageTag.messageId, data.messageId),
          inArray(communityMessageTag.tag, uniqueTags),
        ),
      )
      .returning({ tag: communityMessageTag.tag }),
    ...(uniqueTags.includes(FORUM_ARCHIVE_TAG)
      ? buildArchiveSyncStatements(db, data.threadId, false)
      : []),
    db
      .select({ tag: communityMessageTag.tag })
      .from(communityMessageTag)
      .where(eq(communityMessageTag.messageId, data.messageId)),
  ];
  const results = await runBatchDynamic(db, statements);
  return {
    changed: (results[0] as Array<{ tag: string }>).length > 0,
    tags: (results[results.length - 1] as Array<{ tag: string }>).map((row) => row.tag),
  };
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
    ...buildArchiveSyncStatements(db, data.threadId, data.tags.includes(FORUM_ARCHIVE_TAG)),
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
  const [directRows, nullProbe] = await runBatch(db, [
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
