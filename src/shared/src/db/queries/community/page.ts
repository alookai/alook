import {
  aliasedTable, and, asc, count, desc, eq, exists, getTableColumns,
  inArray, isNull, lt, lte, ne, notExists, or, sql, type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Database } from "../..";
import { runBatch } from "../../batch";
import { communityMessagePage, communityPage, communityPageState } from "../../page-schema";
import { communityCategory, communityChannel, communityMessage } from "../../community-schema";
import { ALOOK_FORWARD_EMBED_KIND } from "../../../community/forward";
import { user } from "../../schema";
import { jsonTextSet } from "../json-set";
import { messageChannelReadableSql } from "./channel";
import { createFlatChannelReadablePlan } from "./channel-readable-sql";

export const BOT_PAGE_PUBLISH_FORBIDDEN_ERROR =
  "Private or DM pages cannot be published to external channels";

const channelColumns = { id: communityChannel.id, type: communityChannel.type, serverId: communityChannel.serverId, parentChannelId: communityChannel.parentChannelId, creatorId: communityChannel.creatorId };

export async function publicShareTokenHash(token: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  let hex = "";
  for (let i = 0; i < 12; i++) hex += bytes[i]!.toString(16).padStart(2, "0");
  return hex;
}

function activeActor(db: Database, actorId: string) {
  return exists(db.select({ id: user.id }).from(user).where(and(eq(user.id, actorId), isNull(user.deletedAt))));
}

function householdActorOfPage(db: Database, actorId: string) {
  return exists(db.select({ id: user.id }).from(user).where(and(
    eq(user.id, actorId),
    isNull(user.deletedAt),
    or(
      eq(user.id, communityPage.ownerUserId),
      and(eq(user.isBot, true), eq(user.ownerUserId, communityPage.ownerUserId)),
    ),
  )));
}

function readableLinks(db: Database, readerId: string) {
  return db.select({ id: communityMessagePage.pageId }).from(communityMessagePage)
    .innerJoin(communityMessage, eq(communityMessage.id, communityMessagePage.messageId))
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .where(and(
      eq(communityMessagePage.pageId, communityPage.id),
      isNull(communityMessage.deletedAt),
      messageChannelReadableSql(db, readerId, channelColumns),
    ));
}

function getReadableResourceQuery(db: Database, id: string, readerId: string, key: "id" | "artifactId" = "id") {
  return db.select().from(communityPage).where(and(eq(communityPage[key], id), activeActor(db, readerId),
    or(householdActorOfPage(db, readerId), exists(readableLinks(db, readerId))))).limit(1);
}

export async function getReadableResource(db: Database, id: string, readerId: string, key: "id" | "artifactId" = "id") {
  const [row] = await getReadableResourceQuery(db, id, readerId, key);
  return row ?? null;
}

export async function getHouseholdResource(db: Database, id: string, actorId: string) {
  const [row] = await db.select(getTableColumns(communityPage))
    .from(communityPage)
    .innerJoin(user, and(
      eq(user.id, actorId),
      isNull(user.deletedAt),
      or(
        eq(user.id, communityPage.ownerUserId),
        and(eq(user.isBot, true), eq(user.ownerUserId, communityPage.ownerUserId)),
      ),
    ))
    .where(eq(communityPage.id, id))
    .limit(1);
  return row ?? null;
}

export async function createPage(db: Database, data: {
  id: string;
  artifactId: string;
  archiveAttachmentId: string;
  ownerUserId: string;
  botId: string;
  type: string;
  title: string;
  createdAt: string;
}) {
  const [row] = await db.insert(communityPage).select(db.select({
    id: sql<string>`${data.id}`.as("id"),
    artifactId: sql<string>`${data.artifactId}`.as("artifact_id"),
    archiveAttachmentId: sql<string>`${data.archiveAttachmentId}`.as("archive_attachment_id"),
    ownerUserId: sql<string>`${data.ownerUserId}`.as("owner_user_id"),
    botId: user.id,
    publicShareToken: sql<string | null>`NULL`.as("public_share_token"),
    type: sql<string>`${data.type}`.as("type"),
    title: sql<string>`${data.title}`.as("title"),
    createdAt: sql<string>`${data.createdAt}`.as("created_at"),
  }).from(user).where(and(
    eq(user.id, data.botId),
    or(
      eq(user.id, data.ownerUserId),
      and(eq(user.isBot, true), sql`+${user.ownerUserId} = ${data.ownerUserId}`),
    ),
    isNull(user.deletedAt),
    activeActor(db, data.ownerUserId),
  ))).onConflictDoNothing({ target: communityPage.id }).returning();
  return row ?? await getReadableResource(db, data.id, data.botId);
}

function privateOrDmScopeSql(
  ch: typeof communityChannel,
  anchorCh: ReturnType<typeof aliasedTable<typeof communityChannel>>,
  anchorCat: ReturnType<typeof alias<typeof communityCategory, string>>,
) {
  return sql<boolean>`(
    ${ch.type} IN ('dm', 'group_dm')
    OR ${ch.serverId} IS NULL
    OR ${anchorCh.serverId} IS NULL
    OR COALESCE(${anchorCat.private}, 0) = 1
  )`;
}

function privateOrDmPageLinks(
  db: Database,
  pageId: SQLWrapper,
  targetChannelId: string,
) {
  const anchorCh = aliasedTable(communityChannel, "pb_priv_anchor");
  const anchorCat = alias(communityCategory, "pb_priv_cat");
  const anchorIdExpr = sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`;
  return db
    .select({ id: communityMessagePage.messageId })
    .from(communityMessagePage)
    .innerJoin(communityMessage, eq(communityMessage.id, communityMessagePage.messageId))
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .leftJoin(anchorCh, eq(anchorCh.id, anchorIdExpr))
    .leftJoin(anchorCat, eq(anchorCat.id, anchorCh.categoryId))
    .where(and(
      eq(communityMessagePage.pageId, pageId),
      isNull(communityMessage.deletedAt),
      ne(communityMessage.channelId, targetChannelId),
      privateOrDmScopeSql(communityChannel, anchorCh, anchorCat),
    ));
}

function readablePublicPageLinksForBot(
  db: Database,
  pageId: SQLWrapper,
  botId: string,
) {
  const anchorCh = aliasedTable(communityChannel, "pb_pub_anchor");
  const anchorCat = alias(communityCategory, "pb_pub_cat");
  const anchorIdExpr = sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`;
  const readPlan = createFlatChannelReadablePlan("pb_pub", botId, {
    prefetchedAnchor: { channel: anchorCh, category: anchorCat },
  });
  return readPlan
    .apply(
      db
        .select({ id: communityMessagePage.messageId })
        .from(communityMessagePage)
        .innerJoin(communityMessage, eq(communityMessage.id, communityMessagePage.messageId))
        .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
        .leftJoin(anchorCh, eq(anchorCh.id, anchorIdExpr))
        .leftJoin(anchorCat, eq(anchorCat.id, anchorCh.categoryId)),
    )
    .where(and(
      eq(communityMessagePage.pageId, pageId),
      isNull(communityMessage.deletedAt),
      sql`NOT ${privateOrDmScopeSql(communityChannel, anchorCh, anchorCat)}`,
      readPlan.where,
    ));
}

function botPagePublishScopeSql(db: Database, botId: string, targetChannelId: string) {
  return and(
    notExists(privateOrDmPageLinks(db, communityPage.id, targetChannelId)),
    or(
      eq(communityPage.botId, botId),
      exists(readablePublicPageLinksForBot(db, communityPage.id, botId)),
    ),
  )!;
}

export async function canBotPublishPageToChannel(
  db: Database,
  data: { pageId: string; botId: string; targetChannelId: string },
): Promise<boolean> {
  const [row] = await db
    .select({ id: communityPage.id })
    .from(communityPage)
    .where(and(
      eq(communityPage.id, data.pageId),
      botPagePublishScopeSql(db, data.botId, data.targetChannelId),
    ))
    .limit(1);
  return row !== undefined;
}

export function pageBindingStatement(
  db: Database,
  data: {
    id: string;
    messageId: string;
    authorId: string;
    botPublishTargetChannelId?: string;
  },
) {
  const scopeGuard = data.botPublishTargetChannelId !== undefined
    ? and(
        householdActorOfPage(db, data.authorId),
        botPagePublishScopeSql(db, data.authorId, data.botPublishTargetChannelId),
      )
    : or(householdActorOfPage(db, data.authorId), exists(readableLinks(db, data.authorId)));
  const authorized = db.select({ id: communityPage.id }).from(communityPage).where(and(
    eq(communityPage.id, data.id),
    activeActor(db, data.authorId),
    scopeGuard,
    exists(db.select({ id: communityMessage.id }).from(communityMessage).where(and(
      eq(communityMessage.id, data.messageId),
      eq(communityMessage.authorId, data.authorId),
    ))),
  ));
  return db
    .insert(communityMessagePage)
    .values({ messageId: data.messageId, pageId: sql<string>`(${authorized})` });
}

const pageAuthor = aliasedTable(user, "page_author");

export type ReadablePageRow = typeof communityPage.$inferSelect & {
  messageId: string;
  sourceBotId: string;
  sourceAuthorId: string;
  sourceAuthorIsBot: boolean | null;
  sourceAuthorOwnerUserId: string | null;
  sourceMessageEmbeds: string | null;
  channelId: string;
  channelType: string;
  channelServerId: string | null;
};

type ReadablePageChannelRow = {
  channelId: string;
  channelType: string;
  channelServerId: string | null;
  messageEmbeds: string | null;
  authorId: string;
  authorIsBot: boolean | null;
  authorOwnerUserId: string | null;
};

function readablePageQuery(db: Database, key: "id" | "artifactId", value: string, readerId: string, sourceMessageId?: string) {
  return db.select({
    ...getTableColumns(communityPage),
    messageId: sql<string>`${communityMessage.id}`.as("rp_message_id"),
    sourceBotId: sql<string>`${communityMessage.authorId}`.as("rp_source_bot_id"),
    sourceAuthorId: sql<string>`${communityMessage.authorId}`.as("rp_source_author_id"),
    sourceAuthorIsBot: sql<boolean | null>`${pageAuthor.isBot}`.as("rp_author_is_bot"),
    sourceAuthorOwnerUserId: sql<string | null>`${pageAuthor.ownerUserId}`.as("rp_author_owner_id"),
    sourceMessageEmbeds: sql<string | null>`${communityMessage.embeds}`.as("rp_embeds"),
    channelId: sql<string>`${communityMessage.channelId}`.as("rp_channel_id"),
    channelType: sql<string>`${communityChannel.type}`.as("rp_channel_type"),
    channelServerId: sql<string | null>`${communityChannel.serverId}`.as("rp_channel_server_id"),
  })
    .from(user)
    .innerJoin(communityPage, eq(communityPage[key], value))
    .innerJoin(communityMessagePage, eq(communityMessagePage.pageId, communityPage.id))
    .innerJoin(communityMessage, eq(communityMessage.id, communityMessagePage.messageId))
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .leftJoin(pageAuthor, eq(pageAuthor.id, communityMessage.authorId))
    .where(and(
      eq(user.id, readerId),
      isNull(user.deletedAt),
      ...(sourceMessageId ? [eq(communityMessagePage.messageId, sourceMessageId)] : []),
      isNull(communityMessage.deletedAt),
      messageChannelReadableSql(db, readerId, channelColumns),
    )).limit(sourceMessageId ? 1 : 2);
}

export async function listByMessageIds(db: Database, messageIds: readonly string[]) {
  const uniqueIds = [...new Set(messageIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return [];
  const msgIds = jsonTextSet(db, uniqueIds).as("page_msg_ids");
  return db
    .select({ ...getTableColumns(communityPage), messageId: communityMessagePage.messageId })
    .from(msgIds)
    .crossJoin(communityMessagePage)
    .crossJoin(communityPage)
    .where(and(
      eq(communityMessagePage.messageId, msgIds.value),
      eq(communityPage.id, communityMessagePage.pageId),
    ))
    .orderBy(asc(communityPage.createdAt), asc(communityPage.id));
}

export async function getReadablePage(db: Database, id: string, readerId: string, sourceMessageId?: string): Promise<ReadablePageRow | null> {
  const rows = (await readablePageQuery(db, "id", id, readerId, sourceMessageId)) as ReadablePageRow[];
  return rows.length === 1 ? rows[0]! : null;
}

function getOwnedPageQuery(db: Database, id: string, ownerUserId: string) {
  return db.select().from(communityPage).where(and(
    eq(communityPage.id, id),
    eq(communityPage.ownerUserId, ownerUserId),
    activeActor(db, ownerUserId),
  )).limit(1);
}

export async function getOwnedPage(db: Database, id: string, ownerUserId: string) {
  const [row] = await getOwnedPageQuery(db, id, ownerUserId);
  return row ?? null;
}

export async function getReadableAndOwnedPage(db: Database, id: string, userId: string) {
  const [readableRows, ownedRows] = await runBatch(db, [
    readablePageQuery(db, "id", id, userId),
    getOwnedPageQuery(db, id, userId),
  ]);
  const linked = readableRows.length === 1 ? (readableRows[0] as ReadablePageRow) : null;
  return { linked, owned: ownedRows[0] ?? null };
}

export async function updateOwnedStaticPage(db: Database, data: {
  id: string;
  ownerUserId: string;
  expectedArchiveAttachmentId: string;
  archiveAttachmentId: string;
  title: string;
}) {
  const [row] = await db.update(communityPage)
    .set({
      archiveAttachmentId: data.archiveAttachmentId,
      title: data.title,
    })
    .where(and(
      eq(communityPage.id, data.id),
      eq(communityPage.ownerUserId, data.ownerUserId),
      eq(communityPage.type, "page"),
      eq(communityPage.archiveAttachmentId, data.expectedArchiveAttachmentId),
      activeActor(db, data.ownerUserId),
    ))
    .returning();
  return row ?? null;
}

export async function deleteOwnedPage(db: Database, id: string, ownerUserId: string) {
  const [row] = await db.delete(communityPage).where(and(
    eq(communityPage.id, id),
    eq(communityPage.ownerUserId, ownerUserId),
    activeActor(db, ownerUserId),
  )).returning({ id: communityPage.id });
  return row ?? null;
}

export async function listOwnedPages(db: Database, ownerUserId: string, options: { limit?: number; cursor?: { createdAt: string; id: string } } = {}) {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
  const owned = and(eq(communityPage.ownerUserId, ownerUserId), activeActor(db, ownerUserId));
  const [summary] = await db.select({ total: count() }).from(communityPage).where(owned);
  const cursor = options.cursor;
  const rows = await db.select({
    id: communityPage.id,
    type: communityPage.type,
    title: communityPage.title,
    botId: communityPage.botId,
    publicShareToken: communityPage.publicShareToken,
    createdAt: communityPage.createdAt,
  }).from(communityPage).where(and(owned, ...(cursor ? [lte(communityPage.createdAt, cursor.createdAt), or(lt(communityPage.createdAt, cursor.createdAt), and(eq(communityPage.createdAt, cursor.createdAt), lt(communityPage.id, cursor.id)))] : [])))
    .orderBy(desc(communityPage.createdAt), desc(communityPage.id)).limit(limit + 1);
  const selected = rows.slice(0, limit);
  const ids = selected.map(row => row.id);
  const counts = ids.length ? await db.select({ id: communityMessagePage.pageId, messageCount: count() }).from(communityMessagePage)
    .where(inArray(communityMessagePage.pageId, ids)).groupBy(communityMessagePage.pageId) : [];
  const messages = new Map(counts.map(row => [row.id, row.messageCount]));
  const last = selected.at(-1);
  return {
    total: summary?.total ?? 0,
    pages: selected.map(row => ({
      id: row.id,
      type: row.type,
      title: row.title,
      botId: row.botId,
      publicAccess: row.publicShareToken !== null,
      createdAt: row.createdAt,
      messageCount: messages.get(row.id) ?? 0,
    })),
    ...(rows.length > limit && last ? { nextCursor: { createdAt: last.createdAt, id: last.id } } : {}),
  };
}

export async function getPageByPublicShareToken(db: Database, token: string) {
  const [row] = await db.select(getTableColumns(communityPage))
    .from(communityPage)
    .innerJoin(user, and(eq(user.id, communityPage.ownerUserId), isNull(user.deletedAt)))
    .where(eq(communityPage.publicShareToken, token))
    .limit(1);
  return row ?? null;
}

export async function listReadablePageChannels(db: Database, id: string, readerId: string): Promise<ReadablePageChannelRow[]> {
  return (await db.select({
    channelId: communityMessage.channelId,
    channelType: communityChannel.type,
    channelServerId: communityChannel.serverId,
    messageEmbeds: communityMessage.embeds,
    authorId: communityMessage.authorId,
    authorIsBot: pageAuthor.isBot,
    authorOwnerUserId: pageAuthor.ownerUserId,
  })
    .from(user)
    .innerJoin(communityMessagePage, eq(communityMessagePage.pageId, id))
    .innerJoin(communityMessage, eq(communityMessage.id, communityMessagePage.messageId))
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .leftJoin(pageAuthor, eq(pageAuthor.id, communityMessage.authorId))
    .where(and(
      eq(user.id, readerId),
      isNull(user.deletedAt),
      isNull(communityMessage.deletedAt),
      messageChannelReadableSql(db, readerId, channelColumns),
    ))
    .limit(20)) as ReadablePageChannelRow[];
}

export async function updatePageTitle(db: Database, id: string, title: string) {
  const [row] = await db.update(communityPage)
    .set({ title })
    .where(and(
      eq(communityPage.id, id),
      or(
        eq(communityPage.type, "docs"),
        eq(communityPage.type, "slides"),
        eq(communityPage.type, "dashboard"),
      ),
    ))
    .returning({
      id: communityPage.id,
      title: communityPage.title,
      publicShareToken: communityPage.publicShareToken,
    });
  return row ?? null;
}

export async function setPagePublicShareToken(db: Database, id: string, ownerUserId: string, token: string | null) {
  const [row] = await db.update(communityPage)
    .set({
      publicShareToken: token === null
        ? null
        : sql<string>`COALESCE(${communityPage.publicShareToken}, ${token})`,
    })
    .where(and(eq(communityPage.id, id), eq(communityPage.ownerUserId, ownerUserId), activeActor(db, ownerUserId)))
    .returning({
      id: communityPage.id,
      artifactId: communityPage.artifactId,
      publicShareToken: communityPage.publicShareToken,
    });
  return row ?? null;
}

export async function getPageState(db: Database, pageId: string) {
  const [row] = await db.select().from(communityPageState).where(eq(communityPageState.pageId, pageId)).limit(1);
  return row ?? null;
}

export async function writePageStateCas(
  db: Database,
  data: { pageId: string; baseVersion: number; stateJson: string; updatedAt: string; updatedBy: string },
) {
  if (data.baseVersion === 0) {
    const [inserted] = await db.insert(communityPageState)
      .values({ pageId: data.pageId, stateJson: data.stateJson, version: 1, updatedAt: data.updatedAt, updatedBy: data.updatedBy })
      .onConflictDoNothing({ target: communityPageState.pageId })
      .returning();
    if (inserted) return inserted;
  }
  const [updated] = await db.update(communityPageState)
    .set({ stateJson: data.stateJson, version: sql`${communityPageState.version} + 1`, updatedAt: data.updatedAt, updatedBy: data.updatedBy })
    .where(and(eq(communityPageState.pageId, data.pageId), eq(communityPageState.version, data.baseVersion)))
    .returning();
  return updated ?? null;
}

export async function listPageLinkedChannelIds(
  db: Database,
  pageId: string,
  limit = 20,
): Promise<string[]> {
  const notForwardedEmbed = sql<boolean>`(
    ${communityMessage.embeds} IS NULL
    OR json_valid(${communityMessage.embeds}) = 0
    OR json_type(${communityMessage.embeds}) <> 'array'
    OR NOT EXISTS (
      SELECT 1 FROM json_each(${communityMessage.embeds})
      WHERE json_type(value) = 'object'
        AND json_extract(value, '$.kind') = ${ALOOK_FORWARD_EMBED_KIND}
    )
  )`;
  const rows = await db
    .selectDistinct({ channelId: communityMessage.channelId })
    .from(communityMessagePage)
    .innerJoin(communityPage, eq(communityPage.id, communityMessagePage.pageId))
    .innerJoin(communityMessage, eq(communityMessage.id, communityMessagePage.messageId))
    .innerJoin(pageAuthor, eq(pageAuthor.id, communityMessage.authorId))
    .where(and(
      eq(communityMessagePage.pageId, pageId),
      isNull(communityMessage.deletedAt),
      or(
        eq(communityMessage.authorId, communityPage.ownerUserId),
        and(sql`+${pageAuthor.isBot} = 1`, eq(pageAuthor.ownerUserId, communityPage.ownerUserId)),
      ),
      notForwardedEmbed,
    ))
    .limit(limit);
  return rows.map((row) => row.channelId);
}
