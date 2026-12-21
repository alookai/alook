import { and, asc, eq, exists, getTableColumns, inArray, isNull, ne, notExists, or, sql } from "drizzle-orm";
import { communityAttachment, communityChannel, communityMessage, communityMessageAttachment, type AttachmentUploadScope } from "../../community-schema";
import { nanoid } from "nanoid";
import { user } from "../../schema";
import type { Database } from "../..";
import { D1_MAX_IN_PARAMS, queryInChunks } from "../chunk";
import { jsonTextSet } from "../json-set";
import { messageChannelReadableSql } from "./channel";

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
  ownUploadScope?: "bot" | "work_thread"
}

export function attachmentReadableSql(
  db: Database,
  userId: string,
  options?: ReadableAttachmentOptions,
) {
  const channelId = options?.channelId;
  const dmScopeFilter =
    options?.excludeDmExceptChannelId === undefined
      ? []
      : options.excludeDmExceptChannelId === null
        ? [ne(communityChannel.type, "dm")]
        : [or(ne(communityChannel.type, "dm"), eq(communityMessage.channelId, options.excludeDmExceptChannelId))];
  const readableMessage = db.select({ id: communityMessage.id }).from(communityMessageAttachment)
    .innerJoin(communityMessage, eq(communityMessage.id, communityMessageAttachment.messageId))
    .innerJoin(communityChannel, eq(communityChannel.id, communityMessage.channelId))
    .where(and(
      eq(communityMessageAttachment.attachmentId, communityAttachment.id),
      ...(channelId ? [eq(communityMessage.channelId, channelId)] : []),
      ...dmScopeFilter,
      messageChannelReadableSql(db, userId, { id: communityChannel.id, type: communityChannel.type, serverId: communityChannel.serverId, parentChannelId: communityChannel.parentChannelId, creatorId: communityChannel.creatorId }),
    ));
  const activeActor = db.select({ id: user.id }).from(user)
    .where(and(
      eq(user.id, userId),
      isNull(user.deletedAt),
      ...(options?.requireHuman ? [eq(user.isBot, false)] : []),
    ));
  const ownScopeFilter = options?.ownUploadScope
    ? [eq(communityAttachment.uploadScope, options.ownUploadScope)]
    : [];
  const uploaderReadable = channelId
    ? and(
        eq(communityAttachment.uploaderId, userId),
        ...ownScopeFilter,
        notExists(
          db.select({ id: communityMessageAttachment.messageId }).from(communityMessageAttachment)
            .where(eq(communityMessageAttachment.attachmentId, communityAttachment.id)),
        ),
      )!
    : ownScopeFilter.length > 0
      ? and(eq(communityAttachment.uploaderId, userId), ...ownScopeFilter)!
      : eq(communityAttachment.uploaderId, userId);
  return and(
    exists(activeActor),
    ...(options?.excludeDmExceptChannelId !== undefined ? [ne(communityAttachment.uploadScope, "remote_clone")] : []),
    or(uploaderReadable, exists(readableMessage)),
  )!;
}

export async function getReadableAttachmentById(
  db: Database,
  id: string,
  userId: string,
  options?: ReadableAttachmentOptions,
) {
  const [row] = await db.select().from(communityAttachment)
    .where(and(eq(communityAttachment.id, id), attachmentReadableSql(db, userId, options))).limit(1);
  return row ?? null;
}

export interface OwnedAttachmentOptions {
  uploadScope?: AttachmentUploadScope
  remoteMachineId?: string
}

export interface BotAttachableAttachmentOptions {
  ownUploadScope?: "bot" | "work_thread"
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
    disallowOtherChannelId?: string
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
      ...(options?.disallowOtherChannelId
        ? [
            notExists(
              db
                .select({ id: communityMessageAttachment.messageId })
                .from(communityMessageAttachment)
                .innerJoin(communityMessage, eq(communityMessage.id, communityMessageAttachment.messageId))
                .where(
                  and(
                    eq(communityMessageAttachment.attachmentId, communityAttachment.id),
                    ne(communityMessage.channelId, options.disallowOtherChannelId),
                  ),
                ),
            ),
          ]
        : []),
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
  return messageAttachments(db, [messageId]);
}

export async function listByMessageIds(db: Database, messageIds: string[]) {
  const rows = await queryInChunks(messageIds, D1_MAX_IN_PARAMS, (ids) => messageAttachments(db, ids));
  return rows.sort((a, b) => a.position - b.position || a.createdAt.localeCompare(b.createdAt));
}
