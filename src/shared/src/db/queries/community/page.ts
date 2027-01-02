import {
  aliasedTable, and, asc, count, desc, eq, exists, getTableColumns,
  inArray, isNotNull, isNull, lt, lte, ne, notExists, or, sql,
} from "drizzle-orm";
import type { Database } from "../..";
import { runBatch } from "../../batch";
import { communityMessagePage, communityPage, communityPageWriter } from "../../page-schema";
import { communityChannel, communityMessage, communityServerMember } from "../../community-schema";
import { ALOOK_FORWARD_EMBED_KIND } from "../../../community/forward";
import { user } from "../../schema";
import { jsonTextSet } from "../json-set";
import { maxInParams, queryInChunks } from "../chunk";
import { messageChannelReadableSql } from "./channel";
import { createFlatChannelReadablePlan } from "./channel-readable-sql";

export const BOT_PAGE_PUBLISH_FORBIDDEN_ERROR =
  "DM pages cannot be published to external channels";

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

function readableShareableLinkQuery(
  db: Database,
  pageId: string,
  readerId: string,
  options?: { targetChannelId?: string; includeAllChannels?: boolean },
) {
  const readPlan = createFlatChannelReadablePlan("ps_read", readerId);
  const nonOneToOneDm = ne(readPlan.anchorChannel.type, "dm");
  const channelGuard = options?.includeAllChannels
    ? undefined
    : options?.targetChannelId
      ? or(nonOneToOneDm, eq(communityMessage.channelId, options.targetChannelId))!
      : nonOneToOneDm;
  return readPlan
    .apply(
      db
        .select({ id: communityMessagePage.messageId })
        .from(communityMessagePage)
        .innerJoin(communityMessage, eq(communityMessage.id, communityMessagePage.messageId))
        .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId)),
    )
    .where(and(
      eq(communityMessagePage.pageId, pageId),
      isNull(communityMessage.deletedAt),
      channelGuard,
      readPlan.where,
    ));
}

export async function canHumanSharePageToChannel(
  db: Database,
  pageId: string,
  userId: string,
  targetChannelId: string,
): Promise<boolean> {
  const [row] = await readableShareableLinkQuery(db, pageId, userId, { targetChannelId }).limit(1);
  return Boolean(row);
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

export async function createPage(db: Database, data: {
  id: string;
  artifactId: string;
  archiveAttachmentId: string;
  ownerUserId: string;
  botId: string;
  type: string;
  title: string;
  excerpt?: string | null;
  createdAt: string;
}) {
  const normalizedExcerpt = data.excerpt === undefined || data.excerpt === null
    ? null
    : data.excerpt.slice(0, 240);
  const [row] = await db.insert(communityPage).select(db.select({
    id: sql<string>`${data.id}`.as("id"),
    artifactId: sql<string>`${data.artifactId}`.as("artifact_id"),
    archiveAttachmentId: sql<string>`${data.archiveAttachmentId}`.as("archive_attachment_id"),
    ownerUserId: sql<string>`${data.ownerUserId}`.as("owner_user_id"),
    botId: user.id,
    publicShareToken: sql<string | null>`NULL`.as("public_share_token"),
    type: sql<string>`${data.type}`.as("type"),
    title: sql<string>`${data.title}`.as("title"),
    excerpt: sql<string | null>`${normalizedExcerpt}`.as("excerpt"),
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

function nonForwardedMessageEmbedsSql() {
  return sql<boolean>`(
    ${communityMessage.embeds} IS NULL
    OR json_valid(${communityMessage.embeds}) = 0
    OR json_type(${communityMessage.embeds}) <> 'array'
    OR NOT EXISTS (
      SELECT 1 FROM json_each(${communityMessage.embeds})
      WHERE json_type(value) = 'object'
        AND json_extract(value, '$.kind') = ${ALOOK_FORWARD_EMBED_KIND}
    )
  )`;
}

export function botPageReadableScopeSql(
  db: Database,
  botId: string,
  options?: { pageId?: string; targetChannelId?: string | null; aliasPrefix?: string },
) {
  const prefix = options?.aliasPrefix ?? "bp";
  const pageIdRef = options?.pageId ?? communityPage.id;
  const unboundOwnPage = and(
    or(eq(communityPage.botId, botId), isNull(communityPage.botId)),
    notExists(
      db
        .select({ id: communityMessagePage.messageId })
        .from(communityMessagePage)
        .innerJoin(communityMessage, eq(communityMessage.id, communityMessagePage.messageId))
        .where(and(
          eq(communityMessagePage.pageId, pageIdRef),
          isNull(communityMessage.deletedAt),
        )),
    ),
  );
  const bpAuthor = aliasedTable(user, `${prefix}_author`);
  const bpViewer = aliasedTable(user, `${prefix}_viewer`);
  const readPlan = createFlatChannelReadablePlan(`${prefix}_read`, botId, {
    viewerUser: bpViewer,
  });
  const nonDmChannel = and(
    ne(communityChannel.type, "dm"),
    ne(communityChannel.type, "group_dm"),
    isNotNull(communityChannel.serverId),
  )!;
  const targetScope = options?.targetChannelId === undefined
    ? undefined
    : options.targetChannelId === null
      ? nonDmChannel
      : or(nonDmChannel, eq(communityMessage.channelId, options.targetChannelId));
  const householdOwner = sql<string>`CASE WHEN +${bpViewer.isBot} = 1
    THEN ${bpViewer.ownerUserId} ELSE ${bpViewer.id} END`;
  const readableBinding = readPlan
    .apply(
      db
        .select({ id: communityMessagePage.messageId })
        .from(communityMessagePage)
        .innerJoin(communityMessage, eq(communityMessage.id, communityMessagePage.messageId))
        .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
        .innerJoin(bpAuthor, eq(bpAuthor.id, communityMessage.authorId))
        .innerJoin(bpViewer, and(eq(bpViewer.id, botId), isNull(bpViewer.deletedAt))),
    )
    .where(and(
      eq(communityMessagePage.pageId, pageIdRef),
      isNull(communityMessage.deletedAt),
      or(
        eq(communityMessage.authorId, householdOwner),
        and(sql`+${bpAuthor.isBot} = 1`, eq(bpAuthor.ownerUserId, householdOwner)),
      ),
      nonForwardedMessageEmbedsSql(),
      targetScope,
      readPlan.where,
    ));
  return or(unboundOwnPage, exists(readableBinding))!;
}

export async function getBotPublishableHouseholdResource(
  db: Database,
  data: { pageId: string; botId: string; targetChannelId: string },
) {
  const [entry] = await listBotPublishableHouseholdResources(db, {
    pageIds: [data.pageId],
    botId: data.botId,
    targetChannelId: data.targetChannelId,
  });
  return entry ?? null;
}

export async function listBotPublishableHouseholdResources(
  db: Database,
  data: { pageIds: readonly string[]; botId: string; targetChannelId: string | null },
) {
  const uniqueIds = [...new Set(data.pageIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return [];
  const scope = botPageReadableScopeSql(db, data.botId, {
    targetChannelId: data.targetChannelId,
  });
  const rows = await queryInChunks(uniqueIds, maxInParams(50), (batch) =>
    db
      .select({
        ...getTableColumns(communityPage),
        canPublish: sql<number>`CASE WHEN ${scope} THEN 1 ELSE 0 END`,
      })
      .from(communityPage)
      .innerJoin(user, and(
        eq(user.id, data.botId),
        isNull(user.deletedAt),
        or(
          eq(user.id, communityPage.ownerUserId),
          and(eq(user.isBot, true), eq(user.ownerUserId, communityPage.ownerUserId)),
        ),
      ))
      .where(inArray(communityPage.id, batch)),
  );
  return rows.map(({ canPublish, ...page }) => ({ page, canPublish: Boolean(canPublish) }));
}

export function pageBindingStatement(
  db: Database,
  data: {
    id: string;
    messageId: string;
    authorId: string;
    botPublishTargetChannelId?: string;
    targetChannelId?: string;
  },
) {
  const scopeGuard = data.botPublishTargetChannelId !== undefined
    ? and(
        householdActorOfPage(db, data.authorId),
        botPageReadableScopeSql(db, data.authorId, {
          pageId: data.id,
          targetChannelId: data.botPublishTargetChannelId,
        }),
      )
    : or(
        householdActorOfPage(db, data.authorId),
        and(
          isNotNull(communityPage.publicShareToken),
          exists(readableShareableLinkQuery(db, data.id, data.authorId, { includeAllChannels: true })),
        ),
        exists(readableShareableLinkQuery(db, data.id, data.authorId, {
          targetChannelId: data.targetChannelId,
        })),
      );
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
const pageCreatorBot = aliasedTable(user, "page_creator_bot");

export type JoinedCreatorBotFields = {
  creatorBotName: string | null;
  creatorBotIsBot: boolean | null;
  creatorBotDeletedAt: string | null;
  creatorBotOwnerUserId: string | null;
};

const creatorBotSelect = () => ({
  creatorBotName: sql<string | null>`${pageCreatorBot.name}`.as("rp_creator_bot_name"),
  creatorBotIsBot: sql<boolean | null>`${pageCreatorBot.isBot}`.as("rp_creator_bot_is_bot"),
  creatorBotDeletedAt: sql<string | null>`${pageCreatorBot.deletedAt}`.as("rp_creator_bot_deleted_at"),
  creatorBotOwnerUserId: sql<string | null>`${pageCreatorBot.ownerUserId}`.as("rp_creator_bot_owner_id"),
});

export type ReadablePageRow = typeof communityPage.$inferSelect & JoinedCreatorBotFields & {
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
    ...creatorBotSelect(),
  })
    .from(user)
    .innerJoin(communityPage, eq(communityPage[key], value))
    .innerJoin(communityMessagePage, eq(communityMessagePage.pageId, communityPage.id))
    .innerJoin(communityMessage, eq(communityMessage.id, communityMessagePage.messageId))
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .leftJoin(pageAuthor, eq(pageAuthor.id, communityMessage.authorId))
    .leftJoin(pageCreatorBot, eq(pageCreatorBot.id, communityPage.botId))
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
  return db
    .select({ ...getTableColumns(communityPage), ...creatorBotSelect() })
    .from(communityPage)
    .leftJoin(pageCreatorBot, eq(pageCreatorBot.id, communityPage.botId))
    .where(and(
      eq(communityPage.id, id),
      eq(communityPage.ownerUserId, ownerUserId),
      activeActor(db, ownerUserId),
    ))
    .limit(1);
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
      or(eq(communityPage.type, "page"), eq(communityPage.type, "game")),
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

export async function listOwnedPages(
  db: Database,
  ownerUserId: string,
  options: { type?: string; limit?: number; cursor?: { createdAt: string; id: string } } = {},
) {
  const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
  const owned = and(
    eq(communityPage.ownerUserId, ownerUserId),
    ...(options.type ? [eq(communityPage.type, options.type)] : []),
    activeActor(db, ownerUserId),
  );
  const [summary] = await db.select({ total: count() }).from(communityPage).where(owned);
  const cursor = options.cursor;
  const rows = await db.select({
    id: communityPage.id,
    type: communityPage.type,
    title: communityPage.title,
    excerpt: communityPage.excerpt,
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
      ...(row.excerpt !== null ? { excerpt: row.excerpt } : {}),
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

export async function isPageBoundToReadOnlyServerForBot(
  db: Database,
  pageId: string,
  botUserId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: communityMessagePage.messageId })
    .from(communityMessagePage)
    .innerJoin(communityPage, eq(communityPage.id, communityMessagePage.pageId))
    .innerJoin(communityMessage, eq(communityMessage.id, communityMessagePage.messageId))
    .innerJoin(pageAuthor, eq(pageAuthor.id, communityMessage.authorId))
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .innerJoin(
      communityServerMember,
      and(
        eq(communityServerMember.serverId, communityChannel.serverId),
        eq(communityServerMember.userId, botUserId),
      ),
    )
    .where(and(
      eq(communityMessagePage.pageId, pageId),
      isNull(communityMessage.deletedAt),
      isNotNull(communityChannel.serverId),
      eq(communityServerMember.botAccessMode, "read_only"),
      or(
        eq(communityMessage.authorId, communityPage.ownerUserId),
        and(sql`+${pageAuthor.isBot} = 1`, eq(pageAuthor.ownerUserId, communityPage.ownerUserId)),
      ),
      nonForwardedMessageEmbedsSql(),
    ))
    .limit(1);
  return Boolean(row);
}

export async function updatePageTitle(
  db: Database,
  id: string,
  title: string,
  excerpt?: string | null,
) {
  const [row] = await db.update(communityPage)
    .set({
      title,
      ...(excerpt !== undefined ? { excerpt: excerpt === null ? null : excerpt.slice(0, 240) } : {}),
    })
    .where(and(
      eq(communityPage.id, id),
      or(
        eq(communityPage.type, "docs"),
        eq(communityPage.type, "slides"),
        eq(communityPage.type, "dashboard"),
        eq(communityPage.type, "skill"),
      ),
    ))
    .returning({
      id: communityPage.id,
      title: communityPage.title,
      excerpt: communityPage.excerpt,
      publicShareToken: communityPage.publicShareToken,
    });
  return row ?? null;
}

export const PAGE_MAX_WRITERS = 50;

export async function isExplicitPageWriter(db: Database, pageId: string, userId: string): Promise<boolean> {
  const [row] = await db
    .select({ userId: communityPageWriter.userId })
    .from(communityPageWriter)
    .innerJoin(user, and(eq(user.id, communityPageWriter.userId), isNull(user.deletedAt)))
    .where(and(eq(communityPageWriter.pageId, pageId), eq(communityPageWriter.userId, userId)))
    .limit(1);
  return Boolean(row);
}

export async function listPageWriters(db: Database, pageId: string) {
  return db
    .select({
      userId: communityPageWriter.userId,
      createdAt: communityPageWriter.createdAt,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
      isBot: user.isBot,
      ownerUserId: user.ownerUserId,
    })
    .from(communityPageWriter)
    .innerJoin(user, and(eq(user.id, communityPageWriter.userId), isNull(user.deletedAt)))
    .where(eq(communityPageWriter.pageId, pageId))
    .orderBy(asc(communityPageWriter.createdAt), asc(communityPageWriter.userId))
    .limit(PAGE_MAX_WRITERS);
}

export async function grantPageWriter(
  db: Database,
  data: { pageId: string; userId: string; grantedBy: string; createdAt?: string; maxWriters?: number },
): Promise<{ ok: true; created: boolean } | { ok: false; code: "page_writer_limit_reached" }> {
  const cap = data.maxWriters ?? PAGE_MAX_WRITERS;
  const createdAt = data.createdAt ?? new Date().toISOString();
  const activeCountSql = sql<number>`(
    SELECT count(*)
    FROM ${communityPageWriter} w
    INNER JOIN ${user} u ON u.id = w.user_id AND u."deletedAt" IS NULL
    WHERE w.page_id = ${data.pageId}
  )`;
  const [inserted] = await db
    .insert(communityPageWriter)
    .select(
      db
        .select({
          pageId: sql<string>`${data.pageId}`.as("page_id"),
          userId: user.id,
          grantedBy: sql<string | null>`${data.grantedBy}`.as("granted_by"),
          createdAt: sql<string>`${createdAt}`.as("created_at"),
        })
        .from(user)
        .where(and(
          eq(user.id, data.userId),
          isNull(user.deletedAt),
          sql`${activeCountSql} < ${cap}`,
        )),
    )
    .onConflictDoNothing({ target: [communityPageWriter.pageId, communityPageWriter.userId] })
    .returning({ userId: communityPageWriter.userId });
  if (inserted) return { ok: true, created: true };
  if (await isExplicitPageWriter(db, data.pageId, data.userId)) {
    return { ok: true, created: false };
  }
  return { ok: false, code: "page_writer_limit_reached" };
}

export async function revokePageWriter(db: Database, pageId: string, userId: string): Promise<boolean> {
  const [removed] = await db
    .delete(communityPageWriter)
    .where(and(eq(communityPageWriter.pageId, pageId), eq(communityPageWriter.userId, userId)))
    .returning({ userId: communityPageWriter.userId });
  return Boolean(removed);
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
