import { and, desc, eq, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Database } from "../..";
import { communityBotFeedback, communityUserFeedback } from "../../feedback-schema";
import { user } from "../../schema";
import {
  BotFeedbackSchema,
  UserFeedbackReplySchema,
  UserFeedbackSchema,
  type BotFeedbackInput,
  type OpsUserFeedbackItem,
  type UserFeedbackInput,
  type UserFeedbackReply,
  type UserFeedbackReplyInput,
} from "../../../community/feedback";

export async function submitFeedback(db: Database, ownerId: string, botId: string, input: BotFeedbackInput) {
  const { text } = BotFeedbackSchema.parse(input);
  const row = { id: nanoid(), ownerId, botId, text, createdAt: new Date().toISOString() };
  await db.insert(communityBotFeedback).values(row);
  return { createdAt: row.createdAt };
}

export async function submitUserFeedback(db: Database, userId: string, input: UserFeedbackInput) {
  const { text } = UserFeedbackSchema.parse(input);
  const row = { id: nanoid(), userId, text, createdAt: new Date().toISOString() };
  await db.insert(communityUserFeedback).values(row);
  return { createdAt: row.createdAt };
}

export async function getLatestUserFeedbackReply(
  db: Database,
  userId: string,
): Promise<UserFeedbackReply | null> {
  const rows = await db
    .select({
      id: communityUserFeedback.id,
      text: communityUserFeedback.text,
      replyText: communityUserFeedback.replyText,
      repliedAt: communityUserFeedback.repliedAt,
      replyReadAt: communityUserFeedback.replyReadAt,
    })
    .from(communityUserFeedback)
    .where(and(
      eq(communityUserFeedback.userId, userId),
      isNotNull(communityUserFeedback.replyText),
      isNotNull(communityUserFeedback.repliedAt),
      isNull(communityUserFeedback.replyDismissedAt),
    ))
    .orderBy(desc(communityUserFeedback.repliedAt), desc(communityUserFeedback.id))
    .limit(1);

  const row = rows[0];
  if (!row || !row.replyText || !row.repliedAt) return null;
  return {
    id: row.id,
    feedbackText: row.text,
    replyText: row.replyText,
    repliedAt: row.repliedAt,
    unread: row.replyReadAt === null,
  };
}

export async function markUserFeedbackReplyRead(
  db: Database,
  userId: string,
  feedbackId: string,
): Promise<{ updated: boolean }> {
  const now = new Date().toISOString();
  const rows = await db
    .update(communityUserFeedback)
    .set({ replyReadAt: now })
    .where(and(
      eq(communityUserFeedback.id, feedbackId),
      eq(communityUserFeedback.userId, userId),
      isNotNull(communityUserFeedback.replyText),
      isNull(communityUserFeedback.replyReadAt),
    ))
    .returning({ id: communityUserFeedback.id });
  return { updated: rows.length > 0 };
}

export async function dismissUserFeedbackReply(
  db: Database,
  userId: string,
  feedbackId: string,
): Promise<{ updated: boolean }> {
  const now = new Date().toISOString();
  const rows = await db
    .update(communityUserFeedback)
    .set({
      replyDismissedAt: now,
      replyReadAt: sql`coalesce(${communityUserFeedback.replyReadAt}, ${now})`,
    })
    .where(and(
      eq(communityUserFeedback.id, feedbackId),
      eq(communityUserFeedback.userId, userId),
      isNotNull(communityUserFeedback.replyText),
    ))
    .returning({ id: communityUserFeedback.id });
  return { updated: rows.length > 0 };
}

export async function listUserFeedbackForOps(
  db: Database,
  options?: { unrepliedOnly?: boolean; limit?: number; before?: string },
): Promise<OpsUserFeedbackItem[]> {
  const limit = Math.min(Math.max(1, Math.floor(options?.limit ?? 20)), 100);
  const before = options?.before ?? new Date(Date.now() + 60_000).toISOString();
  const whereClause = options?.unrepliedOnly
    ? and(isNull(communityUserFeedback.replyText), lte(communityUserFeedback.createdAt, before))
    : lte(communityUserFeedback.createdAt, before);
  const rows = await db
    .select({
      id: communityUserFeedback.id,
      userId: communityUserFeedback.userId,
      userName: user.name,
      userDiscriminator: user.discriminator,
      text: communityUserFeedback.text,
      createdAt: communityUserFeedback.createdAt,
      replyText: communityUserFeedback.replyText,
      repliedAt: communityUserFeedback.repliedAt,
    })
    .from(communityUserFeedback)
    .leftJoin(user, eq(communityUserFeedback.userId, user.id))
    .where(whereClause)
    .orderBy(desc(communityUserFeedback.createdAt), desc(communityUserFeedback.id))
    .limit(limit);

  return rows.map((row) => ({
    id: row.id,
    userId: row.userId,
    handle: row.userName ? `${row.userName}#${row.userDiscriminator ?? "0000"}` : null,
    text: row.text,
    createdAt: row.createdAt,
    replyText: row.replyText,
    repliedAt: row.repliedAt,
  }));
}

export async function replyToUserFeedback(
  db: Database,
  feedbackId: string,
  input: UserFeedbackReplyInput,
): Promise<{
  id: string
  userId: string
  text: string
  replyText: string
  repliedAt: string
} | null> {
  const { text } = UserFeedbackReplySchema.parse(input);
  const now = new Date().toISOString();
  const rows = await db
    .update(communityUserFeedback)
    .set({
      replyText: text,
      repliedAt: now,
      replyReadAt: null,
      replyDismissedAt: null,
    })
    .where(eq(communityUserFeedback.id, feedbackId))
    .returning({
      id: communityUserFeedback.id,
      userId: communityUserFeedback.userId,
      text: communityUserFeedback.text,
      replyText: communityUserFeedback.replyText,
      repliedAt: communityUserFeedback.repliedAt,
    });
  const row = rows[0];
  if (!row || !row.replyText || !row.repliedAt) return null;
  return {
    id: row.id,
    userId: row.userId,
    text: row.text,
    replyText: row.replyText,
    repliedAt: row.repliedAt,
  };
}
