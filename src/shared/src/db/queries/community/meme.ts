import { and, count, desc, eq, inArray, isNull, notExists, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { ATTACHMENT_DISPLAY_MODE_STICKER, MAX_USER_MEMES } from "../../../constants/community";
import { communityAttachment, communityMessageAttachment } from "../../community-schema";
import { communityUserMeme } from "../../meme-schema";
import { communityPage } from "../../page-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";
import { findReferencedAttachmentMediaKeys } from "./reliability";

export interface UserMemeWithAttachmentRow {
  id: string;
  ownerUserId: string;
  attachmentId: string;
  sourceHash: string;
  tag: string;
  lastUsedAt: number | null;
  createdAt: number;
  r2Key: string;
  thumbnailR2Key: string | null;
  filename: string;
  contentType: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  displayMode: string | null;
}

const USER_MEME_WITH_ATTACHMENT_COLUMNS = {
  id: communityUserMeme.id,
  ownerUserId: communityUserMeme.ownerUserId,
  attachmentId: communityUserMeme.attachmentId,
  sourceHash: communityUserMeme.sourceHash,
  tag: communityUserMeme.tag,
  lastUsedAt: communityUserMeme.lastUsedAt,
  createdAt: communityUserMeme.createdAt,
  r2Key: communityAttachment.r2Key,
  thumbnailR2Key: communityAttachment.thumbnailR2Key,
  filename: communityAttachment.filename,
  contentType: communityAttachment.contentType,
  size: communityAttachment.size,
  width: communityAttachment.width,
  height: communityAttachment.height,
  displayMode: communityAttachment.displayMode,
} as const;

export async function listUserMemes(
  db: Database,
  ownerUserId: string,
  limit = MAX_USER_MEMES,
): Promise<UserMemeWithAttachmentRow[]> {
  return db
    .select(USER_MEME_WITH_ATTACHMENT_COLUMNS)
    .from(communityUserMeme)
    .innerJoin(communityAttachment, eq(communityAttachment.id, communityUserMeme.attachmentId))
    .where(eq(communityUserMeme.ownerUserId, ownerUserId))
    .orderBy(desc(communityUserMeme.lastUsedAt), desc(communityUserMeme.createdAt))
    .limit(limit);
}

export async function getUserMemeById(
  db: Database,
  ownerUserId: string,
  memeId: string,
): Promise<UserMemeWithAttachmentRow | null> {
  const [row] = await db
    .select(USER_MEME_WITH_ATTACHMENT_COLUMNS)
    .from(communityUserMeme)
    .innerJoin(communityAttachment, eq(communityAttachment.id, communityUserMeme.attachmentId))
    .where(and(eq(communityUserMeme.id, memeId), eq(communityUserMeme.ownerUserId, ownerUserId)))
    .limit(1);
  return row ?? null;
}

export async function getUserMemeByOwnerAndHash(
  db: Database,
  ownerUserId: string,
  sourceHash: string,
): Promise<UserMemeWithAttachmentRow | null> {
  const [row] = await db
    .select(USER_MEME_WITH_ATTACHMENT_COLUMNS)
    .from(communityUserMeme)
    .innerJoin(communityAttachment, eq(communityAttachment.id, communityUserMeme.attachmentId))
    .where(
      and(
        eq(communityUserMeme.ownerUserId, ownerUserId),
        eq(communityUserMeme.sourceHash, sourceHash),
      ),
    )
    .limit(1);
  return row ?? null;
}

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
  const memeId = input.id ?? nanoid();
  const attachmentId = input.attachmentId ?? nanoid();
  const createdAt = input.createdAt ?? Date.now();
  const attachmentCreatedAt = input.attachmentCreatedAt ?? new Date(createdAt).toISOString();
  const maxMemes = input.maxMemes ?? MAX_USER_MEMES;

  const insertAttachment = db
    .insert(communityAttachment)
    .select(
      db
        .select({
          id: sql<string>`${attachmentId}`.as("id"),
          uploaderId: user.id,
          r2Key: sql<string>`${input.r2Key}`.as("r2_key"),
          thumbnailR2Key: sql<string | null>`${input.thumbnailR2Key}`.as("thumbnail_r2_key"),
          filename: sql<string>`${input.filename}`.as("filename"),
          contentType: sql<string | null>`${input.contentType}`.as("content_type"),
          size: sql<number | null>`${input.size}`.as("size"),
          width: sql<number | null>`${input.width}`.as("width"),
          height: sql<number | null>`${input.height}`.as("height"),
          piiFilters: sql<string | null>`${null}`.as("pii_filters"),
          displayMode: sql<string | null>`${ATTACHMENT_DISPLAY_MODE_STICKER}`.as("display_mode"),
          createdAt: sql<string>`${attachmentCreatedAt}`.as("created_at"),
        })
        .from(user)
        .where(and(eq(user.id, input.ownerUserId), isNull(user.deletedAt))),
    )
    .returning({ id: communityAttachment.id });

  const insertMeme = db
    .insert(communityUserMeme)
    .select(
      db
        .select({
          id: sql<string>`${memeId}`.as("id"),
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
    .onConflictDoNothing({
      target: [communityUserMeme.ownerUserId, communityUserMeme.sourceHash],
    })
    .returning({ id: communityUserMeme.id });

  const cleanupProvisionalAttachment = db
    .delete(communityAttachment)
    .where(
      and(
        eq(communityAttachment.id, attachmentId),
        notExists(
          db
            .select({ one: sql<number>`1` })
            .from(communityUserMeme)
            .where(eq(communityUserMeme.attachmentId, communityAttachment.id)),
        ),
        notExists(
          db
            .select({ one: sql<number>`1` })
            .from(communityMessageAttachment)
            .where(eq(communityMessageAttachment.attachmentId, communityAttachment.id)),
        ),
        notExists(
          db
            .select({ one: sql<number>`1` })
            .from(communityPage)
            .where(eq(communityPage.archiveAttachmentId, communityAttachment.id)),
        ),
      ),
    );

  const [insertedAttachments, insertedMemes] = (await runBatchDynamic(db, [
    insertAttachment,
    insertMeme,
    cleanupProvisionalAttachment,
  ])) as [Array<{ id: string }>, Array<{ id: string }>, unknown];

  if (insertedAttachments.length === 0) {
    return { kind: "uploader_missing" };
  }

  if (insertedMemes.length === 0) {
    return { kind: "conflict" };
  }

  return {
    kind: "created",
    row: {
      id: memeId,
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
    },
  };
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
  if (updated.length === 0) return null;
  return getUserMemeById(db, ownerUserId, memeId);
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
  const deletedMemes = await db
    .delete(communityUserMeme)
    .where(and(eq(communityUserMeme.id, memeId), eq(communityUserMeme.ownerUserId, ownerUserId)))
    .returning({
      id: communityUserMeme.id,
      attachmentId: communityUserMeme.attachmentId,
    });
  const removed = deletedMemes[0];
  if (!removed) {
    return { deleted: false, attachmentId: null, orphanedR2Keys: [] };
  }

  const deletedAttachments = await db
    .delete(communityAttachment)
    .where(
      and(
        eq(communityAttachment.id, removed.attachmentId),
        notExists(
          db
            .select({ one: sql<number>`1` })
            .from(communityMessageAttachment)
            .where(eq(communityMessageAttachment.attachmentId, communityAttachment.id)),
        ),
        notExists(
          db
            .select({ one: sql<number>`1` })
            .from(communityPage)
            .where(eq(communityPage.archiveAttachmentId, communityAttachment.id)),
        ),
        notExists(
          db
            .select({ one: sql<number>`1` })
            .from(communityUserMeme)
            .where(eq(communityUserMeme.attachmentId, communityAttachment.id)),
        ),
      ),
    )
    .returning({
      r2Key: communityAttachment.r2Key,
      thumbnailR2Key: communityAttachment.thumbnailR2Key,
    });

  let orphanedR2Keys: string[] = [];
  const deletedAttachment = deletedAttachments[0];
  if (deletedAttachment) {
    const candidateKeys = [
      deletedAttachment.r2Key,
      ...(deletedAttachment.thumbnailR2Key ? [deletedAttachment.thumbnailR2Key] : []),
    ].filter((key) => key.length > 0);
    if (candidateKeys.length > 0) {
      const stillReferenced = await findReferencedAttachmentMediaKeys(db, candidateKeys);
      orphanedR2Keys = candidateKeys.filter((key) => !stillReferenced.has(key));
    }
  }

  return {
    deleted: true,
    attachmentId: removed.attachmentId,
    orphanedR2Keys,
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
  const identitiesQuery = db
    .select({ id: user.id })
    .from(user)
    .where(or(eq(user.id, userId), and(eq(user.ownerUserId, userId), eq(user.isBot, true))));
  const rows = await db
    .select({
      r2Key: communityAttachment.r2Key,
      thumbnailR2Key: communityAttachment.thumbnailR2Key,
    })
    .from(communityUserMeme)
    .innerJoin(communityAttachment, eq(communityAttachment.id, communityUserMeme.attachmentId))
    .where(inArray(communityUserMeme.ownerUserId, identitiesQuery));
  const keys = new Set<string>();
  for (const row of rows) {
    if (row.r2Key) keys.add(row.r2Key);
    if (row.thumbnailR2Key) keys.add(row.thumbnailR2Key);
  }
  return [...keys];
}
