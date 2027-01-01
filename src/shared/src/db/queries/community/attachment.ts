import { and, asc, eq, exists, getTableColumns, inArray, isNotNull, isNull, ne, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityAttachment,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityMessage,
  communityMessageAttachment,
  type AttachmentUploadScope,
} from "../../community-schema";
import { communityPage } from "../../page-schema";
import { nanoid } from "nanoid";
import { user } from "../../schema";
import type { Database } from "../..";
import { D1_MAX_IN_PARAMS, maxInParams, queryInChunks } from "../chunk";
import { jsonTextSet } from "../json-set";
import { applyFlatChannelReadableFilter } from "./channel-readable-sql";
import { botPageReadableScopeSql } from "./page";

export function buildInsertAttachmentStatement(
  db: Database,
  data: typeof communityAttachment.$inferInsert,
) {
  return db.insert(communityAttachment).select(db.select({
    id: sql<string>`${data.id ?? nanoid()}`.as("id"),
    uploaderId: user.id,
    r2Key: sql<string>`${data.r2Key}`.as("r2_key"),
    thumbnailR2Key: sql<string | null>`${data.thumbnailR2Key ?? null}`.as("thumbnail_r2_key"),
    filename: sql<string>`${data.filename}`.as("filename"),
    contentType: sql<string | null>`${data.contentType ?? null}`.as("content_type"),
    size: sql<number | null>`${data.size ?? null}`.as("size"),
    width: sql<number | null>`${data.width ?? null}`.as("width"),
    height: sql<number | null>`${data.height ?? null}`.as("height"),
    piiFilters: sql<string | null>`${data.piiFilters ?? null}`.as("pii_filters"),
    displayMode: sql<string | null>`${data.displayMode ?? null}`.as("display_mode"),
    uploadScope: data.uploadScope
      ? sql<AttachmentUploadScope>`${data.uploadScope}`.as("upload_scope")
      : sql<AttachmentUploadScope>`CASE WHEN ${user.isBot} = 1 THEN 'bot' ELSE 'human' END`.as("upload_scope"),
    remoteMachineId: sql<string | null>`${data.remoteMachineId ?? null}`.as("remote_machine_id"),
    createdAt: sql<string>`${data.createdAt ?? new Date().toISOString()}`.as("created_at"),
  }).from(user).where(and(eq(user.id, data.uploaderId), isNull(user.deletedAt))));
}

export async function createAttachment(db: Database, data: typeof communityAttachment.$inferInsert) {
  const [row] = await buildInsertAttachmentStatement(db, data).returning();
  if (!row) throw new Error("attachment uploader no longer exists");
  return row;
}

export interface ReadableAttachmentOptions {
  requireHuman?: boolean
  channelId?: string
  excludeDmExceptChannelId?: string | null
  ownUploadScope?: "bot"
  excludeRemoteClone?: boolean
  /** Internal: only set by `getReadableAttachmentById` on unscoped direct reads. */
  allowHouseholdBotPageArchive?: boolean
}

export function attachmentReadableSql(
  db: Database,
  userId: string,
  options?: ReadableAttachmentOptions,
) {
  const channelId = options?.channelId;
  const dmPeer = alias(communityChannelMember, "att_read_dm_peer");
  const blockFwd = alias(communityFriendship, "att_read_bfwd");
  const blockRev = alias(communityFriendship, "att_read_brev");
  const channelRead = applyFlatChannelReadableFilter(
    db
      .select({ id: communityMessage.id })
      .from(communityMessageAttachment)
      .innerJoin(communityMessage, eq(communityMessage.id, communityMessageAttachment.messageId))
      .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId)),
    "att_read",
    userId,
  );
  const nonDmChannel = and(
    ne(communityChannel.type, "dm"),
    ne(communityChannel.type, "group_dm"),
    or(ne(communityChannel.type, "thread"), isNotNull(communityChannel.serverId)),
  )!;
  const dmScopeFilter =
    options?.excludeDmExceptChannelId === undefined
      ? []
      : options.excludeDmExceptChannelId === null
        ? [nonDmChannel]
        : [or(nonDmChannel, eq(communityMessage.channelId, options.excludeDmExceptChannelId))];
  const readableMessage = channelRead.query
    .leftJoin(
      dmPeer,
      and(
        eq(channelRead.anchorChannel.type, "dm"),
        eq(dmPeer.channelId, channelRead.anchorChannel.id),
        eq(dmPeer.relation, "access"),
        ne(dmPeer.userId, userId),
      ),
    )
    .leftJoin(
      blockFwd,
      and(
        eq(channelRead.anchorChannel.type, "dm"),
        sql`+${blockFwd.requesterId} = ${userId}`,
        eq(blockFwd.status, "blocked"),
        eq(blockFwd.addresseeId, dmPeer.userId),
      ),
    )
    .leftJoin(
      blockRev,
      and(
        eq(channelRead.anchorChannel.type, "dm"),
        eq(blockRev.requesterId, dmPeer.userId),
        eq(blockRev.status, "blocked"),
        eq(blockRev.addresseeId, userId),
      ),
    )
    .where(and(
      eq(communityMessageAttachment.attachmentId, communityAttachment.id),
      ...(channelId ? [sql`+${communityMessage.channelId} = ${channelId}`] : []),
      ...dmScopeFilter,
      channelRead.where,
      sql`(${channelRead.anchorChannel.type} <> 'dm' OR (${dmPeer.id} IS NOT NULL AND ${blockFwd.id} IS NULL AND ${blockRev.id} IS NULL))`,
    ));
  const activeActor = db.select({ id: user.id }).from(user)
    .where(and(
      eq(user.id, userId),
      isNull(user.deletedAt),
      ...(options?.requireHuman ? [eq(user.isBot, false)] : []),
    ));
  const requireUnattached = Boolean(channelId || options?.excludeDmExceptChannelId !== undefined);
  const uploaderPredicates = [
    eq(communityAttachment.uploaderId, userId),
    ...(options?.ownUploadScope ? [eq(communityAttachment.uploadScope, options.ownUploadScope)] : []),
    ...(requireUnattached
      ? [
          notExists(
            db.select({ id: communityMessageAttachment.messageId }).from(communityMessageAttachment)
              .where(eq(communityMessageAttachment.attachmentId, communityAttachment.id)),
          ),
        ]
      : []),
  ];
  const uploaderReadable =
    uploaderPredicates.length === 1 ? uploaderPredicates[0]! : and(...uploaderPredicates)!;
  // Keep legacy retired-scope rows excluded from bot reuse without blocking read/delete.
  const scopeExclusions =
    options?.excludeDmExceptChannelId !== undefined
      ? [
          ne(communityAttachment.uploadScope, "remote_clone"),
          ne(communityAttachment.uploadScope, "im_inbound"),
          sql`${communityAttachment.uploadScope} <> 'work_thread'`,
        ]
      : options?.excludeRemoteClone
        ? [ne(communityAttachment.uploadScope, "remote_clone")]
        : [];
  const pageArchiveBot = alias(user, "att_page_bot");
  const householdBotPageArchive = options?.allowHouseholdBotPageArchive
    ? exists(
        db
          .select({ id: communityPage.id })
          .from(communityPage)
          .innerJoin(
            pageArchiveBot,
            and(
              eq(pageArchiveBot.id, userId),
              isNull(pageArchiveBot.deletedAt),
              sql`+${pageArchiveBot.isBot} = 1`,
              eq(pageArchiveBot.ownerUserId, communityPage.ownerUserId),
            ),
          )
          .where(and(
            eq(communityPage.archiveAttachmentId, communityAttachment.id),
            or(eq(communityPage.type, "page"), eq(communityPage.type, "game")),
            botPageReadableScopeSql(db, userId, { aliasPrefix: "att_pg" }),
          )),
      )
    : undefined;
  const readableTarget = householdBotPageArchive
    ? or(uploaderReadable, exists(readableMessage), householdBotPageArchive)
    : or(uploaderReadable, exists(readableMessage));
  return and(
    exists(activeActor),
    ...scopeExclusions,
    readableTarget,
  )!;
}

export async function getReadableAttachmentById(
  db: Database,
  id: string,
  userId: string,
  options?: ReadableAttachmentOptions,
) {
  const allowHouseholdBotPageArchive =
    options?.excludeDmExceptChannelId === undefined
    && !options?.channelId
    && !options?.requireHuman
    && options?.ownUploadScope === undefined;
  const resolvedOptions = allowHouseholdBotPageArchive
    ? { ...options, allowHouseholdBotPageArchive: true }
    : options;
  const [row] = await db.select().from(communityAttachment)
    .where(and(eq(communityAttachment.id, id), attachmentReadableSql(db, userId, resolvedOptions)))
    .limit(1);
  return row ?? null;
}

export interface OwnedAttachmentOptions {
  uploadScope?: AttachmentUploadScope
  remoteMachineId?: string
}

export interface BotAttachableAttachmentOptions {
  ownUploadScope?: "bot"
  targetChannelId?: string
}

export function getBotAttachableAttachmentById(
  db: Database,
  id: string,
  actorUserId: string,
  options?: BotAttachableAttachmentOptions,
) {
  return getReadableAttachmentById(db, id, actorUserId, {
    excludeDmExceptChannelId: options?.targetChannelId ?? null,
    ownUploadScope: options?.ownUploadScope ?? "bot",
  });
}

export async function listBotAttachableAttachmentsByIds(
  db: Database,
  ids: readonly string[],
  actorUserId: string,
  options?: BotAttachableAttachmentOptions,
) {
  const uniqueIds = [...new Set(ids.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return [];
  const readable = attachmentReadableSql(db, actorUserId, {
    excludeDmExceptChannelId: options?.targetChannelId ?? null,
    ownUploadScope: options?.ownUploadScope ?? "bot",
  });
  return queryInChunks(uniqueIds, maxInParams(50), (batch) =>
    db
      .select()
      .from(communityAttachment)
      .where(and(inArray(communityAttachment.id, batch), readable)),
  );
}

export async function getOwnedAttachmentById(
  db: Database,
  id: string,
  uploaderId: string,
  options?: OwnedAttachmentOptions,
) {
  const active = db.select({ id: user.id }).from(user).where(and(eq(user.id, uploaderId), isNull(user.deletedAt)));
  const [row] = await db.select().from(communityAttachment)
    .where(and(
      eq(communityAttachment.id, id),
      eq(communityAttachment.uploaderId, uploaderId),
      ...(options?.uploadScope ? [eq(communityAttachment.uploadScope, options.uploadScope)] : []),
      ...(options?.remoteMachineId !== undefined ? [eq(communityAttachment.remoteMachineId, options.remoteMachineId)] : []),
      exists(active),
    )).limit(1);
  return row ?? null;
}

export async function listOwnedAttachmentsByIds(
  db: Database,
  ids: readonly string[],
  uploaderId: string,
  options?: Pick<OwnedAttachmentOptions, "uploadScope"> & {
    excludeUploadScope?: AttachmentUploadScope
  },
) {
  const uniqueIds = [...new Set(ids.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return [];
  const attIds = jsonTextSet(db, uniqueIds).as("att_ids");
  const active = db.select({ id: user.id }).from(user).where(and(eq(user.id, uploaderId), isNull(user.deletedAt)));
  const rows = await db
    .select(getTableColumns(communityAttachment))
    .from(attIds)
    .crossJoin(communityAttachment)
    .where(and(
      eq(communityAttachment.id, attIds.value),
      eq(communityAttachment.uploaderId, uploaderId),
      ...(options?.uploadScope ? [eq(communityAttachment.uploadScope, options.uploadScope)] : []),
      ...(options?.excludeUploadScope ? [ne(communityAttachment.uploadScope, options.excludeUploadScope)] : []),
      exists(active),
    ));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return uniqueIds.map((id) => byId.get(id)).filter((row): row is NonNullable<typeof row> => row !== undefined);
}

function messageAttachments(db: Database, ids: string[]) {
  // Force SQLite to probe `community_message_attachment` first via CROSS JOIN so
  // sparse-attachment message pages (e.g. 50 messages with 0-2 attachments) do
  // not read all 50 full `community_message` rows before discovering zero hits.
  return db.select({ ...getTableColumns(communityAttachment), uploaderOwnerUserId: user.ownerUserId, messageId: communityMessageAttachment.messageId,
    position: communityMessageAttachment.position, targetId: communityMessage.channelId })
    .from(communityMessageAttachment)
    .crossJoin(communityAttachment)
    .crossJoin(communityMessage)
    .leftJoin(user, and(eq(user.id, communityAttachment.uploaderId), isNull(user.deletedAt)))
    .where(and(
      inArray(communityMessageAttachment.messageId, ids),
      eq(communityAttachment.id, communityMessageAttachment.attachmentId),
      eq(communityMessage.id, communityMessageAttachment.messageId),
    ))
    .orderBy(asc(communityMessageAttachment.position), asc(communityAttachment.createdAt));
}

export async function listMessageAttachments(db: Database, messageId: string) {
  const rows = await messageAttachments(db, [messageId]);
  return rows.sort((a, b) => a.position - b.position || (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
}

export async function listByMessageIds(db: Database, messageIds: string[]) {
  const rows = await queryInChunks(messageIds, D1_MAX_IN_PARAMS, (ids) => messageAttachments(db, ids));
  return rows.sort((a, b) => a.position - b.position || (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
}
