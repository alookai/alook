import { and, count, desc, eq, getTableColumns, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { nanoid } from "nanoid";
import { ATTACHMENT_DISPLAY_MODE_STICKER, MAX_USER_MEMES } from "../../../constants/community";
import { communityAttachment, communityUserMeme } from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";
import { buildInsertAttachmentStatement } from "./attachment";
import { findReferencedAttachmentMediaKeys, unreferencedAttachmentPredicate } from "./reliability";

const selectUserMeme = (db: Database) =>
  db
    .select({
      ...getTableColumns(communityUserMeme),
      r2Key: communityAttachment.r2Key,
      thumbnailR2Key: communityAttachment.thumbnailR2Key,
      filename: communityAttachment.filename,
      contentType: communityAttachment.contentType,
      size: communityAttachment.size,
      width: communityAttachment.width,
      height: communityAttachment.height,
      displayMode: communityAttachment.displayMode,
    })
    .from(communityUserMeme)
    .innerJoin(communityAttachment, eq(communityAttachment.id, communityUserMeme.attachmentId));

export async function listUserMemes(db: Database, ownerUserId: string, limit = MAX_USER_MEMES) {
  return selectUserMeme(db)
    .where(eq(communityUserMeme.ownerUserId, ownerUserId))
    .orderBy(desc(communityUserMeme.lastUsedAt), desc(communityUserMeme.createdAt))
    .limit(limit);
}

export type UserMemeWithAttachmentRow = Awaited<ReturnType<typeof listUserMemes>>[number];

async function findOneUserMeme(db: Database, where: SQL | undefined): Promise<UserMemeWithAttachmentRow | null> {
  const [row] = await selectUserMeme(db).where(where).limit(1);
  return row ?? null;
}

export const getUserMemeById = (db: Database, ownerUserId: string, memeId: string) =>
  findOneUserMeme(db, and(eq(communityUserMeme.id, memeId), eq(communityUserMeme.ownerUserId, ownerUserId)));

export const getUserMemeByOwnerAndHash = (db: Database, ownerUserId: string, sourceHash: string) =>
  findOneUserMeme(db, and(eq(communityUserMeme.ownerUserId, ownerUserId), eq(communityUserMeme.sourceHash, sourceHash)));

export async function countUserMemes(db: Database, ownerUserId: string): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(communityUserMeme)
    .where(eq(communityUserMeme.ownerUserId, ownerUserId));
  return row?.value ?? 0;
}

export type CreateUserMemeWithAttachmentResult =
  | { kind: "created"; row: UserMemeWithAttachmentRow }
  | { kind: "conflict" }
  | { kind: "uploader_missing" };

export async function createUserMemeWithAttachment(
  db: Database,
  input: {
    id?: string;
    attachmentId?: string;
    ownerUserId: string;
    r2Key: string;
    thumbnailR2Key: string | null;
    filename: string;
    contentType: string;
    size: number;
    width: number | null;
    height: number | null;
    sourceHash: string;
    tag: string;
    createdAt?: number;
    attachmentCreatedAt?: string;
    maxMemes?: number;
  },
): Promise<CreateUserMemeWithAttachmentResult> {
  const id = input.id ?? nanoid();
  const attachmentId = input.attachmentId ?? nanoid();
  const createdAt = input.createdAt ?? Date.now();
  const maxMemes = input.maxMemes ?? MAX_USER_MEMES;
  const row: UserMemeWithAttachmentRow = {
    id,
    ownerUserId: input.ownerUserId,
    attachmentId,
    sourceHash: input.sourceHash,
    tag: input.tag,
    lastUsedAt: null,
    createdAt,
    r2Key: input.r2Key,
    thumbnailR2Key: input.thumbnailR2Key,
    filename: input.filename,
    contentType: input.contentType,
    size: input.size,
    width: input.width,
    height: input.height,
    displayMode: ATTACHMENT_DISPLAY_MODE_STICKER,
  };

  const insertAttachment = buildInsertAttachmentStatement(db, {
    ...row,
    id: attachmentId,
    uploaderId: input.ownerUserId,
    createdAt: input.attachmentCreatedAt ?? new Date(createdAt).toISOString(),
  }).returning({ id: communityAttachment.id });

  const insertMeme = db
    .insert(communityUserMeme)
    .select(
      db
        .select({
          id: sql<string>`${id}`.as("id"),
          ownerUserId: user.id,
          attachmentId: sql<string>`${attachmentId}`.as("attachment_id"),
          sourceHash: sql<string>`${input.sourceHash}`.as("source_hash"),
          tag: sql<string>`${input.tag}`.as("tag"),
          lastUsedAt: sql<number | null>`${null}`.as("last_used_at"),
          createdAt: sql<number>`${createdAt}`.as("created_at"),
        })
        .from(user)
        .where(
          and(
            eq(user.id, input.ownerUserId),
            isNull(user.deletedAt),
            sql`(SELECT COUNT(*) FROM ${communityUserMeme} WHERE ${communityUserMeme.ownerUserId} = ${input.ownerUserId}) < ${maxMemes}`,
          ),
        ),
    )
    .onConflictDoNothing({ target: [communityUserMeme.ownerUserId, communityUserMeme.sourceHash] })
    .returning({ id: communityUserMeme.id });

  const [insertedAttachments, insertedMemes] = (await runBatchDynamic(db, [
    insertAttachment,
    insertMeme,
    db
      .delete(communityAttachment)
      .where(and(eq(communityAttachment.id, attachmentId), unreferencedAttachmentPredicate(db))),
  ])) as [Array<{ id: string }>, Array<{ id: string }>, unknown];

  if (insertedAttachments.length === 0) return { kind: "uploader_missing" };
  return insertedMemes.length === 0 ? { kind: "conflict" } : { kind: "created", row };
}

export async function updateUserMemeTag(
  db: Database,
  ownerUserId: string,
  memeId: string,
  tag: string,
): Promise<UserMemeWithAttachmentRow | null> {
  const updated = await db
    .update(communityUserMeme)
    .set({ tag })
    .where(and(eq(communityUserMeme.id, memeId), eq(communityUserMeme.ownerUserId, ownerUserId)))
    .returning({ id: communityUserMeme.id });
  return updated.length === 0 ? null : getUserMemeById(db, ownerUserId, memeId);
}

export interface DeleteUserMemeResult {
  deleted: boolean;
  attachmentId: string | null;
  orphanedR2Keys: string[];
}

export async function deleteUserMeme(
  db: Database,
  ownerUserId: string,
  memeId: string,
): Promise<DeleteUserMemeResult> {
  const [removed] = await db
    .delete(communityUserMeme)
    .where(and(eq(communityUserMeme.id, memeId), eq(communityUserMeme.ownerUserId, ownerUserId)))
    .returning({ attachmentId: communityUserMeme.attachmentId });
  if (!removed) return { deleted: false, attachmentId: null, orphanedR2Keys: [] };

  const [deletedAttachment] = await db
    .delete(communityAttachment)
    .where(and(eq(communityAttachment.id, removed.attachmentId), unreferencedAttachmentPredicate(db)))
    .returning({ r2Key: communityAttachment.r2Key, thumbnailR2Key: communityAttachment.thumbnailR2Key });

  const candidateKeys = deletedAttachment
    ? [deletedAttachment.r2Key, deletedAttachment.thumbnailR2Key].filter((k): k is string => Boolean(k))
    : [];
  const referenced =
    candidateKeys.length > 0 ? await findReferencedAttachmentMediaKeys(db, candidateKeys) : null;
  return {
    deleted: true,
    attachmentId: removed.attachmentId,
    orphanedR2Keys: referenced ? candidateKeys.filter((key) => !referenced.has(key)) : [],
  };
}

export async function touchUserMemesLastUsed(
  db: Database,
  ownerUserId: string,
  attachmentIds: readonly string[],
  nowMs = Date.now(),
): Promise<number> {
  const uniqueIds = [...new Set(attachmentIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return 0;
  const updated = await db
    .update(communityUserMeme)
    .set({ lastUsedAt: nowMs })
    .where(
      and(
        eq(communityUserMeme.ownerUserId, ownerUserId),
        inArray(communityUserMeme.attachmentId, jsonTextSet(db, uniqueIds)),
      ),
    )
    .returning({ id: communityUserMeme.id });
  return updated.length;
}

export async function listOwnedMemeMediaKeysForAccount(
  db: Database,
  userId: string,
): Promise<string[]> {
  const identities = db
    .select({ id: user.id })
    .from(user)
    .where(or(eq(user.id, userId), and(eq(user.ownerUserId, userId), eq(user.isBot, true))));
  const rows = await db
    .select({ r2Key: communityAttachment.r2Key, thumbnailR2Key: communityAttachment.thumbnailR2Key })
    .from(communityUserMeme)
    .innerJoin(communityAttachment, eq(communityAttachment.id, communityUserMeme.attachmentId))
    .where(inArray(communityUserMeme.ownerUserId, identities));
  const keys = new Set<string>();
  for (const row of rows) {
    if (row.r2Key) keys.add(row.r2Key);
    if (row.thumbnailR2Key) keys.add(row.thumbnailR2Key);
  }
  return [...keys];
}
