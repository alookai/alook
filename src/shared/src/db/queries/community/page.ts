import { and, asc, count, desc, eq, exists, getTableColumns, gt, inArray, isNull, lt, lte, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Database } from "../../index";
import { communityMessagePage, communityPage } from "../../page-schema";
import { communityChannel, communityMessage } from "../../community-schema";
import { user, verification } from "../../schema";
import { messageChannelReadableSql } from "./channel";

const channelColumns = { id: communityChannel.id, type: communityChannel.type, serverId: communityChannel.serverId, parentChannelId: communityChannel.parentChannelId };
const PUBLIC_SUBJECT_PREFIX = "public:";

export async function publicShareTokenHash(token: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  let hex = "";
  for (let i = 0; i < 12; i++) hex += bytes[i]!.toString(16).padStart(2, "0");
  return hex;
}

export async function publicShareSubject(token: string): Promise<string> {
  return `${PUBLIC_SUBJECT_PREFIX}${await publicShareTokenHash(token)}`;
}

export async function matchesPublicShareSubject(token: string | null | undefined, subject: string): Promise<boolean> {
  if (!token || !subject.startsWith(PUBLIC_SUBJECT_PREFIX)) return false;
  const given = subject.slice(PUBLIC_SUBJECT_PREFIX.length);
  if (!/^[0-9a-f]{24}$/.test(given)) return false;
  const expected = await publicShareTokenHash(token);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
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
    .where(and(eq(communityMessagePage.pageId, communityPage.id), messageChannelReadableSql(db, readerId, channelColumns)));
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
    eq(user.isBot, true),
    sql`+${user.ownerUserId} = ${data.ownerUserId}`,
    isNull(user.deletedAt),
    activeActor(db, data.ownerUserId),
  ))).onConflictDoNothing({ target: communityPage.id }).returning();
  return row ?? await getReadableResource(db, data.id, data.botId);
}

export function pageBindingStatement(db: Database, data: { id: string; messageId: string; authorId: string }) {
  const authorized = db.select({ id: communityPage.id }).from(communityPage).where(and(
    eq(communityPage.id, data.id), activeActor(db, data.authorId),
    or(householdActorOfPage(db, data.authorId), exists(readableLinks(db, data.authorId))),
    exists(db.select({ id: communityMessage.id }).from(communityMessage).where(and(eq(communityMessage.id, data.messageId), eq(communityMessage.authorId, data.authorId)))),
  ));
  return db.insert(communityMessagePage).values({ messageId: data.messageId, pageId: sql<string>`(${authorized})` });
}

function readablePageQuery(db: Database, key: "id" | "artifactId", value: string, readerId: string, sourceMessageId?: string) {
  return db.select({ ...getTableColumns(communityPage), messageId: communityMessage.id, sourceBotId: communityMessage.authorId, channelId: communityMessage.channelId, channelType: communityChannel.type })
    .from(communityPage).innerJoin(communityMessagePage, eq(communityMessagePage.pageId, communityPage.id))
    .innerJoin(communityMessage, eq(communityMessage.id, communityMessagePage.messageId))
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .where(and(eq(communityPage[key], value), ...(sourceMessageId ? [eq(communityMessagePage.messageId, sourceMessageId)] : []), activeActor(db, readerId),
      messageChannelReadableSql(db, readerId, channelColumns))).limit(sourceMessageId ? 1 : 2);
}

export async function getReadablePage(db: Database, id: string, readerId: string, sourceMessageId?: string) {
  const rows = await readablePageQuery(db, "id", id, readerId, sourceMessageId);
  return rows.length === 1 ? rows[0]! : null;
}

export function getPublishedPage(db: Database, id: string, actorId: string) {
  return getReadableResource(db, id, actorId);
}

function listReadablePageChannelsQuery(db: Database, artifactId: string, readerId: string) {
  return db.selectDistinct({ channelId: communityMessage.channelId, channelType: communityChannel.type }).from(communityPage)
    .innerJoin(communityMessagePage, eq(communityMessagePage.pageId, communityPage.id))
    .innerJoin(communityMessage, eq(communityMessage.id, communityMessagePage.messageId))
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .where(and(eq(communityPage.artifactId, artifactId), activeActor(db, readerId), messageChannelReadableSql(db, readerId, channelColumns)));
}

export async function listReadablePageChannels(db: Database, artifactId: string, readerId: string) {
  return listReadablePageChannelsQuery(db, artifactId, readerId);
}

export async function getPageAccessContext(db: Database, artifactId: string, readerId: string) {
  const pageQuery = db.select({
    ...getTableColumns(communityPage),
    isHouseholdMember: sql<number>`CASE WHEN ${householdActorOfPage(db, readerId)} THEN 1 ELSE 0 END`.as("is_household_member"),
  }).from(communityPage).where(and(
    eq(communityPage.artifactId, artifactId),
    activeActor(db, readerId),
    or(householdActorOfPage(db, readerId), exists(readableLinks(db, readerId))),
  )).limit(1);
  const channelsQuery = listReadablePageChannelsQuery(db, artifactId, readerId);
  const [pageRows, channels] = typeof db.batch === "function"
    ? await db.batch([pageQuery, channelsQuery])
    : await Promise.all([pageQuery, channelsQuery]);
  const row = pageRows[0];
  if (!row) return { page: null, channels: [], isHouseholdMember: false };
  const { isHouseholdMember, ...page } = row;
  return { page, channels, isHouseholdMember: isHouseholdMember === 1 };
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

export async function getPageByArtifactIdForPublicCheck(db: Database, artifactId: string) {
  const [row] = await db.select({
    id: communityPage.id,
    artifactId: communityPage.artifactId,
    ownerUserId: communityPage.ownerUserId,
    publicShareToken: communityPage.publicShareToken,
  }).from(communityPage)
    .innerJoin(user, and(eq(user.id, communityPage.ownerUserId), isNull(user.deletedAt)))
    .where(eq(communityPage.artifactId, artifactId))
    .limit(1);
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

const userViewerTicket = z.strictObject({
  kind: z.literal("user").optional(),
  userId: z.string().min(1),
  pageId: z.string().min(1),
  origin: z.url(),
  sourceMessageId: z.string().min(1).optional(),
});

const publicViewerTicket = z.strictObject({
  kind: z.literal("public"),
  publicTokenHash: z.string().regex(/^[0-9a-f]{24}$/),
  pageId: z.string().min(1),
  origin: z.url(),
});

const viewerTicket = z.union([publicViewerTicket, userViewerTicket]);

export type CreatePageViewerTicketInput =
  | { hash: string; kind?: "user"; userId: string; pageId: string; origin: string; sourceMessageId?: string; expiresAt: string; now: string }
  | { hash: string; kind: "public"; publicTokenHash: string; pageId: string; origin: string; expiresAt: string; now: string };

export async function createPageViewerTicket(db: Database, input: CreatePageViewerTicketInput) {
  const isPublic = input.kind === "public";
  const identifier = isPublic ? `alook-page:public:${input.pageId}` : `alook-page:${input.userId}`;
  const value = isPublic
    ? JSON.stringify({ kind: "public", publicTokenHash: input.publicTokenHash, pageId: input.pageId, origin: input.origin })
    : JSON.stringify({ kind: "user", userId: input.userId, pageId: input.pageId, origin: input.origin, ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}) });
  const expired = db.select({ id: verification.id }).from(verification).where(and(eq(verification.identifier, identifier), lt(verification.expiresAt, input.now))).orderBy(asc(verification.expiresAt)).limit(32);
  const cleanup = db.delete(verification).where(inArray(verification.id, expired));
  const insert = db.insert(verification).values({ id: `alook-page:${input.hash}`, identifier, value, expiresAt: input.expiresAt, createdAt: input.now, updatedAt: input.now });
  if (typeof db.batch === "function") {
    await db.batch([cleanup, insert]);
  } else {
    await cleanup;
    await insert;
  }
}

export async function consumePageViewerTicket(db: Database, hash: string, origin: string, now: string) {
  const [row] = await db.delete(verification).where(and(eq(verification.id, `alook-page:${hash}`), gt(verification.expiresAt, now))).returning({ value: verification.value });
  if (!row) return null;
  let input: unknown; try { input = JSON.parse(row.value); } catch { return null; }
  const parsed = viewerTicket.safeParse(input);
  if (!parsed.success || parsed.data.origin !== origin) return null;
  if (parsed.data.kind === "public") {
    const [page] = await db.select(getTableColumns(communityPage))
      .from(communityPage)
      .innerJoin(user, and(eq(user.id, communityPage.ownerUserId), isNull(user.deletedAt)))
      .where(eq(communityPage.id, parsed.data.pageId))
      .limit(1);
    const subject = `${PUBLIC_SUBJECT_PREFIX}${parsed.data.publicTokenHash}`;
    if (!page || !(await matchesPublicShareSubject(page.publicShareToken, subject))) return null;
    return { kind: "public" as const, page, subject, name: "Guest" };
  }
  const pageQuery = parsed.data.sourceMessageId
    ? readablePageQuery(db, "id", parsed.data.pageId, parsed.data.userId, parsed.data.sourceMessageId)
    : getOwnedPageQuery(db, parsed.data.pageId, parsed.data.userId);
  const userQuery = db.select({ id: user.id, name: user.name }).from(user).where(and(eq(user.id, parsed.data.userId), isNull(user.deletedAt))).limit(1);
  const [pageRows, userRows] = typeof db.batch === "function"
    ? await db.batch([pageQuery, userQuery])
    : await Promise.all([pageQuery, userQuery]);
  const page = pageRows.length === 1 ? pageRows[0]! : null;
  const viewer = userRows[0] ?? null;
  if (!page || !viewer) return null;
  return { kind: "user" as const, page, userId: parsed.data.userId, user: viewer, subject: viewer.id, name: viewer.name };
}
