import { advanceReadStateRevisionsForUsersBuilder, humanUserExistsCondition } from "./read-state-revision";
import { aliasedTable, eq, ne, and, asc, desc, exists, gt, gte, isNotNull, isNull, lt, lte, or, notExists, notInArray, sql, inArray, count, type GetColumnData } from "drizzle-orm";
import {
  communityMessage,
  communityChannel,
  communityReadState,
  communityReadStateRevision,
  communityMessageSeq,
  communityChannelMember,
  communityMention,
  communityQuestionTodo,
  communityMessageTag,
  communityAttachment,
  communityMessageAttachment,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import { nanoid } from "nanoid";
import type { Database } from "../../index";
import { jsonTextSet } from "../_json-set";
import type { CommunityMessagePosition } from "../../../community-resources";
import { DECISION_CARD_MESSAGE_TYPE } from "../../../community-decision-card";
import { attachmentReadableSql } from "./attachment";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "../../../constants/community";
import { createLogger } from "../../../logger";
import { chunk, D1_MAX_IN_PARAMS, maxRowsPerInsert } from "../_chunk";

// The canonical sender admits bursts of up to 30 requests per actor. Keep the
// ordinary-send retry budget above a full admitted collision wave so a hot
// channel drains to distinct seqs instead of surfacing a false 500, while
// still bounding pathological contention. Aligned sends remain single-shot:
// their first seq conflict returns null below.
const MAX_SEQ_CLAIM_ATTEMPTS = 64;

async function getIssuedSeq(db: Database, channelId: string): Promise<number> {
  const rows = await db
    .select({ nextSeq: communityMessageSeq.nextSeq })
    .from(communityMessageSeq)
    .where(eq(communityMessageSeq.channelId, channelId));
  return rows[0]?.nextSeq ?? 0;
}

function errorChainMessages(error: unknown): string[] {
  const messages: string[] = [];
  const visited = new Set<unknown>();
  let current = error;
  while (current && !visited.has(current)) {
    visited.add(current);
    if (current instanceof Error) {
      messages.push(current.message);
      current = current.cause;
      continue;
    }
    messages.push(String(current));
    break;
  }
  return messages;
}

function isMessageSeqConflict(error: unknown): boolean {
  return errorChainMessages(error).some((message) =>
    /not null constraint failed: community_message_seq.next_seq/i.test(message) ||
    (/unique constraint failed/i.test(message) &&
      ((message.includes("community_message.channel_id") && message.includes("community_message.seq")) ||
        message.includes("uq_community_message_channel_seq")))
  );
}

export function isMessageAttachmentConflict(error: unknown): boolean {
  return errorChainMessages(error).some((message) =>
    /not null constraint failed: community_message.content/i.test(message)
  );
}

const DEFAULT_LIMIT = 50;

const log = createLogger({ service: "community-queries" });

function safeParseEmbeds(raw: string | null, messageId: string): unknown | undefined {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch (err) {
    log.warn("embeds_parse_failed", { messageId, err });
    return undefined;
  }
}

export type CreateMessageData = {
  id?: string;
  authorId: string;
  /**
   * Human authors participate in the account read-state revision contract;
   * bots intentionally keep their single-machine cursor semantics. The
   * unified Web funnel passes this explicitly. Low-level/system callers
   * default to bot so historical bot card writers cannot accidentally mint
   * human realtime state.
   */
  authorKind?: "human" | "bot";
  content: string;
  channelId: string;
  type?: string;
  mentionType?: string;
  replyToId?: string;
  embeds?: string;
  /** Back-reference stamped on friend-approval DM card messages only. */
  friendshipId?: string;
  /**
   * Client-supplied idempotency key. When present it is persisted so a resend
   * carrying the same nonce dedupes on (author_id, client_nonce). NULL/absent =
   * today's behavior (never deduped). See mutation-idempotency plan.
   */
  clientNonce?: string;
  /**
   * Extra Drizzle statements to commit in the SAME atomic batch as the message
   * insert (zero new round-trip). The bot-send routes use this to bump the
   * per-day sent activity rollup for the heatmap; human sends pass nothing. The
   * statements run only if the message row is written (they share the batch's
   * all-or-nothing fate — a lost CAS rolls the whole batch back, so a lost race
   * correctly skips them). This function stays
   * identity-agnostic: the CALLER decides what to append, not `createMessage`.
   */
  extraStatements?: unknown[];
  attachmentIds?: string[];
  mentions?: { userId: string; kind: string }[];
  participants?: { userId: string; source: string }[];
  forumThread?: {
    id: string;
    serverId: string;
    name: string;
  };
  /**
   * When `type === "question"`, assignees to index in `community_question_todo`
   * in the same atomic batch so Inbox Todo queries scan only the viewer's own
   * assigned questions.
   */
  questionAssigneeUserIds?: string[];
  /**
   * When set alongside `replyToId`, atomically gate the author's
   * `community_read_state` watermark bump inside the same batch so it advances
   * only when no other unread peer message (excluding already-answered
   * `question` cards) remains in the channel.
   */
  preserveReadStateWhenOtherUnread?: { serverId?: string };
  /**
   * When true alongside `replyToId`, mark the author's unread mention/reply
   * row on `replyToId` as read in the same atomic batch.
   */
  markReplyMentionRead?: boolean;
  /**
   * When true, omit the author's `community_read_state` watermark upsert so
   * system-authored bot cards (e.g. `bot_error` DM alerts) do not advance the
   * bot's cursor past unread peer messages sent before the bot failed.
   */
  skipAuthorWatermark?: boolean;
};

export async function createMessage(
  db: Database,
  data: CreateMessageData & { expectedSeq?: undefined }
): Promise<Awaited<ReturnType<typeof insertMessageRow>>>;
export async function createMessage(
  db: Database,
  data: CreateMessageData & { expectedSeq: number }
): Promise<Awaited<ReturnType<typeof insertMessageRow>> | null>;
export async function createMessage(
  db: Database,
  data: CreateMessageData & { expectedSeq?: number }
) {
  const aligned = data.expectedSeq !== undefined;
  let expectedSeq = data.expectedSeq ?? await getIssuedSeq(db, data.channelId);

  for (let attempt = 0; ; attempt++) {
    try {
      return await insertMessageRow(db, data, expectedSeq);
    } catch (error) {
      if (!isMessageSeqConflict(error)) throw error;
      if (aligned) return null;
      if (attempt === MAX_SEQ_CLAIM_ATTEMPTS - 1) throw error;
      expectedSeq = await getIssuedSeq(db, data.channelId);
    }
  }
}

async function insertMessageRow(db: Database, data: CreateMessageData, expectedSeq: number) {
  const seq = expectedSeq + 1;
  const now = new Date().toISOString();
  const messageId = data.id ?? nanoid();
  const authorIsHuman = data.authorKind === "human";

  // A failed counter claim must abort the batch even when old message rows
  // have been deleted. next_seq is NOT NULL; a stale claim violates it.
  const currentCounter = db.select({ value: communityMessageSeq.nextSeq })
    .from(communityMessageSeq)
    .where(eq(communityMessageSeq.channelId, data.channelId));
  const claimSeq = db
    .insert(communityMessageSeq)
    .values({
      channelId: data.channelId,
      nextSeq: sql`CASE WHEN coalesce((${currentCounter}), 0) = ${expectedSeq} THEN ${seq} ELSE NULL END`,
    })
    .onConflictDoUpdate({
      target: communityMessageSeq.channelId,
      set: { nextSeq: sql`CASE WHEN ${communityMessageSeq.nextSeq} = ${expectedSeq} THEN ${seq} ELSE NULL END` },
    })
    .returning({ nextSeq: communityMessageSeq.nextSeq });

  const attachmentIds = data.attachmentIds ?? [];
  if (attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error("too many message attachments");
  }
  const eligibleAttachments = (ids: string[]) => db.select({ value: count() })
    .from(communityAttachment)
    .where(and(
      inArray(communityAttachment.id, ids),
      attachmentReadableSql(db, data.authorId),
    ));
  const attachmentChecks = [attachmentIds]
    .filter((ids) => ids.length > 0)
    .map((ids) => sql`(${eligibleAttachments(ids)}) = ${ids.length}`);
  const checkedContent = attachmentChecks.length === 0 ? data.content
    : sql<string>`CASE WHEN ${and(...attachmentChecks)} THEN ${data.content} ELSE NULL END`;

  const insertMsg = db
    .insert(communityMessage)
    .values({
      id: messageId,
      authorId: data.authorId,
      content: checkedContent,
      channelId: data.channelId,
      type: data.type ?? "default",
      mentionType: data.mentionType ?? null,
      replyToId: data.replyToId ?? null,
      embeds: data.embeds ?? null,
      friendshipId: data.friendshipId ?? null,
      clientNonce: data.clientNonce ?? null,
      createdAt: now,
      seq,
    })
    .returning();

  const scopeUpdate = db
    .update(communityChannel)
    .set({
      lastMessageAt: now,
      messageCount: sql`${communityChannel.messageCount} + 1`,
    })
    .where(eq(communityChannel.id, data.channelId));

  type InsertedMessage = Awaited<typeof insertMsg>[number];
  const buildAuthorWatermark = () => {
    const preserve = data.preserveReadStateWhenOtherUnread;
    if (!preserve || !data.replyToId) {
      return db
        .insert(communityReadState)
        .values({
          userId: data.authorId,
          channelId: data.channelId,
          lastReadAt: now,
          lastReadMessageId: messageId,
          lastReadSeq: seq,
        })
        .onConflictDoUpdate({
          target: [communityReadState.userId, communityReadState.channelId],
          set: { lastReadAt: now, lastReadMessageId: messageId, lastReadSeq: seq },
          setWhere: sql`${communityReadState.lastReadSeq} < ${seq}`,
        });
    }

    const existingReadState = aliasedTable(communityReadState, "preserve_existing_read_state");
    const otherMsg = aliasedTable(communityMessage, "preserve_other_unread");
    const answeredReply = aliasedTable(communityMessage, "preserve_answered_reply");
    const notAnsweredByAuthor = or(
      ne(otherMsg.type, DECISION_CARD_MESSAGE_TYPE),
      notExists(
        db
          .select({ one: sql<number>`1` })
          .from(answeredReply)
          .where(
            and(
              eq(answeredReply.channelId, otherMsg.channelId),
              eq(answeredReply.replyToId, otherMsg.id),
              eq(answeredReply.authorId, data.authorId),
            ),
          ),
      ),
    )!;
    const baseSelectFields = {
      id: sql<string>`lower(hex(randomblob(16)))`.as("id"),
      userId: sql<string>`${data.authorId}`.as("user_id"),
      channelId: communityMessage.channelId,
      lastReadAt: communityMessage.createdAt,
      lastReadMessageId: communityMessage.id,
      lastReadSeq: communityMessage.seq,
      revision: sql<number>`0`.as("revision"),
    };
    const selected = preserve.serverId
      ? db
          .select(baseSelectFields)
          .from(communityMessage)
          .leftJoin(
            existingReadState,
            and(
              eq(existingReadState.userId, data.authorId),
              eq(existingReadState.channelId, data.channelId),
            ),
          )
          .leftJoin(
            communityServerMember,
            and(
              eq(communityServerMember.serverId, preserve.serverId),
              eq(communityServerMember.userId, data.authorId),
            ),
          )
          .where(
            and(
              eq(communityMessage.id, messageId),
              notExists(
                db
                  .select({ one: sql<number>`1` })
                  .from(otherMsg)
                  .where(
                    and(
                      eq(otherMsg.channelId, data.channelId),
                      ne(otherMsg.authorId, data.authorId),
                      ne(otherMsg.id, messageId),
                      ne(otherMsg.id, data.replyToId),
                      or(
                        and(
                          isNotNull(existingReadState.id),
                          gt(otherMsg.seq, sql<number>`COALESCE(${existingReadState.lastReadSeq}, 0)`),
                        ),
                        and(
                          isNull(existingReadState.id),
                          isNotNull(communityServerMember.id),
                          gt(otherMsg.createdAt, communityServerMember.joinedAt),
                        ),
                      ),
                      notAnsweredByAuthor,
                    ),
                  ),
              ),
            ),
          )
          .limit(1)
      : db
          .select(baseSelectFields)
          .from(communityMessage)
          .leftJoin(
            existingReadState,
            and(
              eq(existingReadState.userId, data.authorId),
              eq(existingReadState.channelId, data.channelId),
            ),
          )
          .where(
            and(
              eq(communityMessage.id, messageId),
              notExists(
                db
                  .select({ one: sql<number>`1` })
                  .from(otherMsg)
                  .where(
                    and(
                      eq(otherMsg.channelId, data.channelId),
                      ne(otherMsg.authorId, data.authorId),
                      ne(otherMsg.id, messageId),
                      ne(otherMsg.id, data.replyToId),
                      gt(otherMsg.seq, sql<number>`COALESCE(${existingReadState.lastReadSeq}, 0)`),
                      notAnsweredByAuthor,
                    ),
                  ),
              ),
            ),
          )
          .limit(1);

    return db
      .insert(communityReadState)
      .select(selected)
      .onConflictDoUpdate({
        target: [communityReadState.userId, communityReadState.channelId],
        set: {
          lastReadAt: sql`excluded.last_read_at`,
          lastReadMessageId: sql`excluded.last_read_message_id`,
          lastReadSeq: sql`excluded.last_read_seq`,
        },
        setWhere: sql`${communityReadState.lastReadSeq} < excluded.last_read_seq`,
      });
  };
  const authorWatermarkStatements = data.skipAuthorWatermark ? [] : [buildAuthorWatermark()];
  const markReplyMentionStatements = data.markReplyMentionRead && data.replyToId ? [
    db
      .update(communityMention)
      .set({ read: 1 })
      .where(
        and(
          eq(communityMention.userId, data.authorId),
          eq(communityMention.messageId, data.replyToId),
          eq(communityMention.read, 0),
        ),
      ),
  ] : [];
  const attachmentStatements = attachmentIds.length === 0 ? [] : [
    db.insert(communityMessageAttachment).values(attachmentIds.map((attachmentId, position) => ({ messageId, attachmentId, position }))),
  ];
  const threadStatements = data.forumThread ? [
    db.insert(communityChannel).values({
      id: data.forumThread.id,
      serverId: data.forumThread.serverId,
      parentChannelId: data.channelId,
      parentMessageId: messageId,
      name: data.forumThread.name,
      type: "thread",
      topic: "",
      creatorId: data.authorId,
      createdAt: now,
    }),
    db.insert(communityChannelMember).values({
      channelId: data.forumThread.id,
      userId: data.authorId,
      relation: "notify",
      source: "spoke",
    }),
  ] : [];
  const mentionStatements = chunk(data.mentions ?? [], maxRowsPerInsert(6)).map((mentions) =>
    db.insert(communityMention).values(mentions.map((mention) => ({ messageId, createdAt: now, ...mention })))
  );
  const questionAssigneeIds = data.type === DECISION_CARD_MESSAGE_TYPE
    ? [...new Set((data.questionAssigneeUserIds ?? []).filter((userId) => userId !== data.authorId))]
    : [];
  const questionTodoStatements = chunk(questionAssigneeIds, maxRowsPerInsert(5)).map((assigneeUserIds) =>
    db.insert(communityQuestionTodo).values(
      assigneeUserIds.map((userId) => ({
        userId,
        messageId,
        channelId: data.channelId,
        createdAt: now,
        dismissedAt: null,
      })),
    ).onConflictDoNothing({
      target: [communityQuestionTodo.userId, communityQuestionTodo.messageId],
    })
  );
  const participantStatements = chunk(data.participants ?? [], maxRowsPerInsert(7)).map((participants) =>
    db.insert(communityChannelMember).values(participants.map((participant) => ({
      channelId: data.channelId,
      relation: "notify",
      ...participant,
    }))).onConflictDoNothing({
      target: [communityChannelMember.channelId, communityChannelMember.userId, communityChannelMember.relation],
    }).returning({ userId: communityChannelMember.userId })
  );
  const humanRevision = authorIsHuman
    ? db
        .insert(communityReadStateRevision)
        .values({ userId: data.authorId, revision: 1 })
        .onConflictDoUpdate({
          target: communityReadStateRevision.userId,
          set: { revision: sql`${communityReadStateRevision.revision} + 1` },
        })
        .returning({ revision: communityReadStateRevision.revision })
    : null;
  const humanRevisionStatements = humanRevision ? [humanRevision] : [];
  const baseStatements = [
    claimSeq,
    insertMsg,
    scopeUpdate,
    // Bump account revision BEFORE author watermark upsert so the
    // community_read_state revision-stamping trigger records the new revision.
    ...humanRevisionStatements,
    ...authorWatermarkStatements,
    ...markReplyMentionStatements,
    ...attachmentStatements,
    ...threadStatements,
    ...(data.extraStatements ?? []),
    ...mentionStatements,
    ...questionTodoStatements,
    ...participantStatements,
  ];
  const humanRevisionIndex = humanRevision ? 3 : -1;
  const participantStart = baseStatements.length - participantStatements.length;
  const joinedParticipants = (results: any[]): string[] => results
    .slice(participantStart, participantStart + participantStatements.length)
    .flatMap((rows: Array<{ userId: string }>) => rows.map((row) => row.userId));
  const createdThread = data.forumThread ? { id: data.forumThread.id, name: data.forumThread.name, createdAt: now } : undefined;
  if (!authorIsHuman) {
    const results = (await db.batch(baseStatements as any)) as any[];
    return { ...(results[1] as InsertedMessage[])[0]!, joinedParticipantUserIds: joinedParticipants(results), createdThread };
  }

  const results = (await db.batch(baseStatements as any)) as any[];
  const msg = (results[1] as InsertedMessage[])[0]!;
  const revisionRows = results[humanRevisionIndex] as Array<{ revision: number }> | undefined;
  const revision = revisionRows?.[0]?.revision;
  if (revision === undefined) throw new Error("human author read-state revision missing");
  return { ...msg, readStateRevision: revision, joinedParticipantUserIds: joinedParticipants(results), createdThread };
}

/**
 * Cascading rollback of a message row. Reserved for compensating a message
 * that was written moments before but a follow-up dependency failed to
 * persist (approval-request, attachment reserve, etc.). Do NOT use for
 * user-facing message deletion — that path should soft-delete / tombstone.
 *
 * Reverts everything `insertMessageRow` wrote:
 *   1. DELETE the message row itself.
 *   2. Channel/DM lastMessageAt (recomputed via `MAX(createdAt)` subquery so
 *      concurrent inserts keep their timestamps) + `messageCount -= 1` on
 *      channel (DM has no counter).
 *   3. Every `communityReadState` row still pointing at the message: if a
 *      prior message in scope exists, revert the pointer to it (guarded by
 *      `lastReadMessageId = messageId` so a concurrent advance keeps its newer
 *      state); if this was the first-ever message in scope, DELETE each row so
 *      the schema's
 *      "materialized ⇒ lastReadMessageId IS NOT NULL" invariant holds — the
 *      next send re-inserts through `.onConflictDoUpdate`, and the DELETE
 *      completes inside the same batch so no partial-UNIQUE-index collision.
 *
 * Idempotent — if the message is already gone (double-rollback race), the
 * initial SELECT returns nothing and the whole cascade is skipped.
 */
export async function hardDeleteMessage(db: Database, messageId: string) {
  return hardDeleteMessageAttempt(db, messageId, 0);
}

async function hardDeleteMessageAttempt(
  db: Database,
  messageId: string,
  attempt: number
) {
  const msgRows = await db
    .select({
      id: communityMessage.id,
      channelId: communityMessage.channelId,
      authorId: communityMessage.authorId,
      seq: communityMessage.seq,
      createdAt: communityMessage.createdAt,
    })
    .from(communityMessage)
    .where(eq(communityMessage.id, messageId))
    .limit(1);
  const msg = msgRows[0];
  if (!msg) return null;

  // Prior-in-scope message for the read-state revert. Pre-fetched because
  // Drizzle's D1 batch driver serializes each statement independently and
  // cannot pipe one statement's result into another. Safe: the read-state
  // UPDATE in the batch is guarded by `lastReadMessageId = messageId`, so a
  // concurrent same-author advance past our seq keeps its own newer state
  // regardless of what this prior lookup returns.
  const scopeMatch = eq(communityMessage.channelId, msg.channelId);
  const priorRows = await db
    .select({
      id: communityMessage.id,
      seq: communityMessage.seq,
      createdAt: communityMessage.createdAt,
    })
    .from(communityMessage)
    .where(and(scopeMatch, lt(communityMessage.seq, msg.seq)))
    .orderBy(desc(communityMessage.seq))
    .limit(1);
  const prior = priorRows[0];

  const impactedHumanQueries = [
    db
      .selectDistinct({ userId: communityReadState.userId })
      .from(communityReadState)
      .where(and(
        humanUserExistsCondition(db, communityReadState.userId),
        eq(communityReadState.channelId, msg.channelId),
        eq(communityReadState.lastReadMessageId, messageId),
      )),
    db
      .selectDistinct({ userId: communityMention.userId })
      .from(communityMention)
      .where(and(
        humanUserExistsCondition(db, communityMention.userId),
        eq(communityMention.messageId, messageId),
      )),
  ] as const;
  const [impactedPointers, impactedMentions] = await Promise.all(impactedHumanQueries);
  const currentImpactedUserIds = impactedHumanQueries[0].union(impactedHumanQueries[1]).as("current_impacted_humans");
  const impactedUserIds = [...new Set([
    ...impactedPointers,
    ...impactedMentions,
  ].map((row) => row.userId))];
  const rootStillExists = exists(
    db
      .select({ one: sql<number>`1` })
      .from(communityMessage)
      .where(eq(communityMessage.id, messageId))
  );
  const userHasEffect = (userIdSql: ReturnType<typeof sql>) => sql<boolean>`(
    EXISTS (
      SELECT 1 FROM ${communityReadState} AS current_state
      WHERE current_state.user_id = ${userIdSql}
        AND current_state.channel_id = ${msg.channelId}
        AND current_state.last_read_message_id = ${messageId}
    )
    OR EXISTS (
      SELECT 1 FROM ${communityMention} AS current_mention
      WHERE current_mention.user_id = ${userIdSql}
        AND current_mention.message_id = ${messageId}
    )
  )`;
  const impactedHumansStable = notExists(db.select({ one: sql<number>`1` })
    .from(currentImpactedUserIds)
    .where(notInArray(currentImpactedUserIds.userId, jsonTextSet(db, impactedUserIds))));
  const enumeratedUserHasEffect = userHasEffect(sql`CAST(value AS TEXT)`);

  const deleteMsg = db
    .delete(communityMessage)
    .where(and(eq(communityMessage.id, messageId), impactedHumansStable))
    .returning({ id: communityMessage.id });

  // `lastMessageAt` is an INLINE `MAX(createdAt)` subquery — never pre-fetched.
  // A concurrent writer inserting a newer message between our SELECT above and
  // this UPDATE would otherwise get its timestamp clobbered. Same rule for
  // `messageCount - 1`: a JS-side `oldCount - 1` would clobber any concurrent
  // insert that landed between the pre-batch SELECT and this UPDATE.
  const scopeUpdate = db
    .update(communityChannel)
    .set({
      messageCount: sql`${communityChannel.messageCount} - 1`,
      lastMessageAt: sql<
        string | null
      >`(SELECT MAX(${communityMessage.createdAt}) FROM ${communityMessage} WHERE ${communityMessage.channelId} = ${msg.channelId} AND ${communityMessage.id} != ${messageId})`,
    })
    .where(and(
      eq(communityChannel.id, msg.channelId),
      rootStillExists,
      impactedHumansStable,
    ));

  const readStateWhere = and(
    eq(communityReadState.channelId, msg.channelId),
    eq(communityReadState.lastReadMessageId, messageId),
    rootStillExists,
    impactedHumansStable,
  );

  const readStateStmt = prior
    ? db
        .update(communityReadState)
        .set({
          lastReadMessageId: prior.id,
          lastReadSeq: prior.seq,
          lastReadAt: prior.createdAt,
        })
        .where(readStateWhere)
    : db.delete(communityReadState).where(readStateWhere);

  const revisionStatements = impactedUserIds.length > 0
    ? [advanceReadStateRevisionsForUsersBuilder(
        db,
        impactedUserIds,
        and(rootStillExists, impactedHumansStable, enumeratedUserHasEffect)!,
      )]
    : [];
  const revisionIndex = revisionStatements.length > 0 ? 0 : -1;
  const deleteIndex = revisionStatements.length + 2;
  const results = await db.batch([
    ...revisionStatements,
    scopeUpdate,
    readStateStmt,
    deleteMsg,
  ] as any) as unknown[];
  const deleted = (results[deleteIndex] as Array<{ id: string }>).length > 0;
  if (!deleted) {
    /* istanbul ignore next -- real workerd stable-guard retry/exhaustion oracle */
    const roots = await db
      .select({ id: communityMessage.id })
      .from(communityMessage)
      .where(eq(communityMessage.id, messageId))
      .limit(1);
    /* istanbul ignore if -- real workerd stable-guard retry/exhaustion oracle */
    if (roots.length > 0) {
      if (attempt >= 4) throw new Error("message read-state audience did not stabilize");
      return hardDeleteMessageAttempt(db, messageId, attempt + 1);
    }
    return null;
  }
  const readStateRevisions = revisionIndex >= 0
    ? results[revisionIndex] as Array<{ userId: string; revision: number }>
    : [];
  return { readStateRevisions };
}

const messageProjection = {
  id: communityMessage.id,
  authorId: communityMessage.authorId,
  content: communityMessage.content,
  type: communityMessage.type,
  mentionType: communityMessage.mentionType,
  replyToId: communityMessage.replyToId,
  embeds: communityMessage.embeds,
  createdAt: communityMessage.createdAt,
  channelId: communityMessage.channelId,
  authorName: user.name,
  authorImage: user.image,
  authorAvatarVersion: user.avatarVersion,
} as const;

const listedMessageProjection = {
  ...messageProjection,
  seq: communityMessage.seq,
  friendshipId: communityMessage.friendshipId,
  clientNonce: communityMessage.clientNonce,
  authorEmail: user.email,
} as const;

export type ListedMessageRow = Omit<{
  [K in keyof typeof listedMessageProjection]: GetColumnData<typeof listedMessageProjection[K]>
}, "embeds"> & { embeds: unknown };

function parseEmbeds<T extends { id: string; embeds: string | null }>(row: T) {
  const { embeds, ...rest } = row;
  return { ...rest, embeds: safeParseEmbeds(embeds, row.id) };
}

export async function listMessages(
  db: Database,
  opts: {
    channelId: string;
    cursor?: { createdAt: string; id: string };
    limit?: number;
    tag?: string;
  }
) {
  const limit = opts.limit ?? DEFAULT_LIMIT;

  const conditions: ReturnType<typeof eq>[] = [
    eq(communityMessage.channelId, opts.channelId),
  ];

  if (opts.cursor) {
    conditions.push(
      lte(communityMessage.createdAt, opts.cursor.createdAt) as ReturnType<typeof eq>,
      or(
        lt(communityMessage.createdAt, opts.cursor.createdAt),
        and(
          eq(communityMessage.createdAt, opts.cursor.createdAt),
          lt(communityMessage.id, opts.cursor.id)
        )
      )! as ReturnType<typeof eq>
    );
  }
  const rows = opts.tag
    ? await db
      .select(listedMessageProjection)
      .from(communityMessage)
      .innerJoin(user, eq(communityMessage.authorId, user.id))
      .innerJoin(communityMessageTag, and(
        eq(communityMessageTag.messageId, communityMessage.id),
        eq(communityMessageTag.tag, opts.tag),
      ))
      .where(and(...conditions))
      .orderBy(desc(communityMessage.createdAt), desc(communityMessage.id))
      .limit(limit)
    : await db
      .select(listedMessageProjection)
      .from(communityMessage)
      .innerJoin(user, eq(communityMessage.authorId, user.id))
      .where(and(...conditions))
      .orderBy(desc(communityMessage.createdAt), desc(communityMessage.id))
      .limit(limit);

  return rows.map(parseEmbeds);
}

/**
 * Windowed page centered on `anchor` — used by the client's "jump to unread"
 * and "jump to reply" flows. Returns the older half (strictly before the
 * anchor, DESC) and the newer half (INCLUSIVE of the anchor, ASC) separately
 * so the caller can encode `hasMoreOlder` / `hasMoreNewer` without re-deriving
 * boundary math.
 *
 * The two halves are fetched in parallel (`Promise.all`) — they share no state
 * beyond the anchor tuple. Each half fetches one extra row past the requested
 * window size to detect a "more available" boundary.
 */
export async function listMessagesAround(
  db: Database,
  opts: {
    channelId: string;
    anchor: { createdAt: string; id: string };
    limit?: number;
    tag?: string;
  }
): Promise<{
  older: ListedMessageRow[];
  newer: ListedMessageRow[];
  hasMoreOlder: boolean;
  hasMoreNewer: boolean;
}> {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const olderHalf = Math.ceil(limit / 2);
  const newerHalf = Math.floor(limit / 2);

  const scopeConds: ReturnType<typeof eq>[] = [
    eq(communityMessage.channelId, opts.channelId),
  ];

  const olderCond = and(
    lte(communityMessage.createdAt, opts.anchor.createdAt),
    or(
      lt(communityMessage.createdAt, opts.anchor.createdAt),
      and(
        eq(communityMessage.createdAt, opts.anchor.createdAt),
        lt(communityMessage.id, opts.anchor.id)
      )
    )
  )! as ReturnType<typeof eq>;

  const newerCond = and(
    gte(communityMessage.createdAt, opts.anchor.createdAt),
    or(
      gt(communityMessage.createdAt, opts.anchor.createdAt),
      and(
        eq(communityMessage.createdAt, opts.anchor.createdAt),
        // gte via (id > anchor.id OR id = anchor.id) — no ORM `gte` combinator on
        // text; expressing it as two comparisons is the shortest Drizzle-only path.
        or(
          gt(communityMessage.id, opts.anchor.id),
          eq(communityMessage.id, opts.anchor.id)
        )!
      )
    )
  )! as ReturnType<typeof eq>;

  const selectOlder = () => db
      .select(listedMessageProjection)
      .from(communityMessage)
      .innerJoin(user, eq(communityMessage.authorId, user.id))
  const selectNewer = () => db
      .select(listedMessageProjection)
      .from(communityMessage)
      .innerJoin(user, eq(communityMessage.authorId, user.id))

  const [olderRows, newerRows] = await Promise.all([
    (opts.tag
      ? selectOlder().innerJoin(communityMessageTag, and(
        eq(communityMessageTag.messageId, communityMessage.id),
        eq(communityMessageTag.tag, opts.tag),
      ))
      : selectOlder())
      .where(and(...scopeConds, olderCond))
      .orderBy(desc(communityMessage.createdAt), desc(communityMessage.id))
      .limit(olderHalf + 1),
    (opts.tag
      ? selectNewer().innerJoin(communityMessageTag, and(
        eq(communityMessageTag.messageId, communityMessage.id),
        eq(communityMessageTag.tag, opts.tag),
      ))
      : selectNewer())
      .where(and(...scopeConds, newerCond))

      .orderBy(asc(communityMessage.createdAt), asc(communityMessage.id))
      .limit(newerHalf + 1 + 1),
  ]);

  const hasMoreOlder = olderRows.length > olderHalf;
  const older = (hasMoreOlder ? olderRows.slice(0, olderHalf) : olderRows).map(parseEmbeds);

  const newerBudget = newerHalf + 1;
  const hasMoreNewer = newerRows.length > newerBudget;
  const newer = (hasMoreNewer ? newerRows.slice(0, newerBudget) : newerRows).map(parseEmbeds);

  return { older, newer, hasMoreOlder, hasMoreNewer };
}

/**
 * Rows strictly newer than `since`, in chronological ASC order. Used by the
 * client's cache-hydration and WS-reconnect catch-up flows to top-off a stale
 * cache without re-fetching everything.
 *
 * Returns `limit + 1` rows when more exist; the caller trims to `limit` and
 * sets `hasMoreNewer`.
 */
export async function listMessagesSince(
  db: Database,
  opts: {
    channelId: string;
    since: { createdAt: string; id: string };
    limit?: number;
    tag?: string;
  }
): Promise<ListedMessageRow[]> {
  const limit = opts.limit ?? DEFAULT_LIMIT;
  const conditions: ReturnType<typeof eq>[] = [
    eq(communityMessage.channelId, opts.channelId),
  ];

  conditions.push(
    gte(communityMessage.createdAt, opts.since.createdAt) as ReturnType<typeof eq>,
    or(
      gt(communityMessage.createdAt, opts.since.createdAt),
      and(
        eq(communityMessage.createdAt, opts.since.createdAt),
        gt(communityMessage.id, opts.since.id)
      )
    )! as ReturnType<typeof eq>
  );

  const baseQuery = db
    .select(listedMessageProjection)
    .from(communityMessage)
    .innerJoin(user, eq(communityMessage.authorId, user.id));
  const rows = await (opts.tag
    ? baseQuery.innerJoin(communityMessageTag, and(
      eq(communityMessageTag.messageId, communityMessage.id),
      eq(communityMessageTag.tag, opts.tag),
    ))
    : baseQuery)
    .where(and(...conditions))
    .orderBy(asc(communityMessage.createdAt), asc(communityMessage.id))
    .limit(limit + 1);

  return rows.map(parseEmbeds);
}

export async function listRecentMessagesForDuplicateCheck(db: Database, channelId: string) {
  return db.select({
    authorId: communityMessage.authorId,
    name: user.name,
    discriminator: user.discriminator,
    content: communityMessage.content,
    type: communityMessage.type,
    embeds: communityMessage.embeds,
    createdAt: communityMessage.createdAt,
  })
    .from(communityMessage)
    .innerJoin(user, eq(user.id, communityMessage.authorId))
    .where(eq(communityMessage.channelId, channelId))
    .orderBy(desc(communityMessage.createdAt), desc(communityMessage.id))
    .limit(3);
}

/**
 * The largest `seq` value in a channel or DM scope, or `0` for an empty
 * scope. Consumed by the message-list envelope so the client can compute
 * `↓ N` (unread count vs. `latestSeq`) and drive `?since` catch-up without a
 * second round-trip.
 */
export async function getLatestMessageSeq(
  db: Database,
  target: { channelId: string }
): Promise<number> {
  // `MAX()` returns NULL when the channel is empty; coalesce to 0 to keep the
  // shape of `latestSeq` scalar rather than optional. No ORM aggregator for
  // MAX in Drizzle — same `sql\`MAX(...)\`` idiom as `getLatestMessagesByChannelIds`.
  const rows = await db
    .select({ maxSeq: sql<number | null>`MAX(${communityMessage.seq})` })
    .from(communityMessage)
    .where(eq(communityMessage.channelId, target.channelId));

  return rows[0]?.maxSeq ?? 0;
}

/**
 * Batched form of `getLatestMessage` for the mass mark-read path.
 *
 * Returns one row per channel that HAS messages — empty channels are omitted
 * from the output. That omission is load-bearing: the invariant forbids
 * writing a read-state row without a `lastReadMessageId`, so the caller must
 * be able to tell "no message → no write" from a single lookup.
 *
 * — one SQL round-trip regardless of channel count.
 */
export async function getLatestMessagesByChannelIds(
  db: Database,
  channelIds: string[]
): Promise<Array<{ channelId: string; id: string; createdAt: string; seq: number }>> {
  const uniqueIds = [...new Set(channelIds)];
  if (uniqueIds.length === 0) return [];

  const encodedChannelIds = JSON.stringify(uniqueIds);
  const targetChannelId = sql<string>`CAST(latest_target.value AS TEXT)`;
  const latestDates = db
    .select({
      channelId: targetChannelId.as("latest_channel_id"),
      maxCreatedAt: sql<string | null>`(SELECT MAX(latest_m.created_at) FROM ${communityMessage} AS latest_m WHERE latest_m.channel_id = ${targetChannelId})`.as("max_created_at"),
    })
    .from(sql`json_each(${encodedChannelIds}) AS latest_target`)
    .as("latest_dates");

  const rows = await db
    .select({
      channelId: communityMessage.channelId,
      id: communityMessage.id,
      createdAt: communityMessage.createdAt,

      seq: communityMessage.seq,
    })
    .from(latestDates)
    .innerJoin(
      communityMessage,
      and(
        eq(communityMessage.channelId, latestDates.channelId),
        eq(communityMessage.createdAt, latestDates.maxCreatedAt)
      )
    );

  // Deduplicate on channelId: two messages in the same channel could share an
  // exact `createdAt` (millisecond collisions on batched inserts). Pick the
  // greater id — mirrors the `desc(createdAt), desc(id)` order used by
  // `getLatestMessage` so single-vs-batched callers agree.
  const bestByChannel = new Map<string, { channelId: string; id: string; createdAt: string; seq: number }>();
  for (const r of rows) {
    if (!r.channelId) continue;
    const existing = bestByChannel.get(r.channelId);
    if (!existing || r.id > existing.id) {
      bestByChannel.set(r.channelId, {
        channelId: r.channelId,
        id: r.id,
        createdAt: r.createdAt,
        seq: r.seq,
      });
    }
  }
  return Array.from(bestByChannel.values());
}

/**
 * Look up a single message by (channel-or-DM scope, seq). `seq === 0` is the
 * legacy pre-migration sentinel — callers must reject it before calling this
 * (see `resolve`/`bumpReadCursor` routes), it is never a real, addressable
 * message.
 */
export async function getMessageByChannelAndSeq(
  db: Database,
  target: { channelId: string },
  seq: number
) {
  const rows = await db
    .select({
      id: communityMessage.id,
      authorId: communityMessage.authorId,
      content: communityMessage.content,
      createdAt: communityMessage.createdAt,
      channelId: communityMessage.channelId,
      seq: communityMessage.seq,
      replyToId: communityMessage.replyToId,
      type: communityMessage.type,
      embeds: communityMessage.embeds,
    })
    .from(communityMessage)
    .where(and(eq(communityMessage.channelId, target.channelId), eq(communityMessage.seq, seq)));
  return rows[0] ?? null;
}

export async function listMessagesByChannelAndSeqs(
  db: Database,
  channelId: string,
  seqs: readonly number[],
): Promise<Array<{ id: string; channelId: string; seq: number }>> {
  const uniqueSeqs = [...new Set(seqs.filter((seq) => Number.isInteger(seq) && seq > 0))];
  if (uniqueSeqs.length === 0) return [];
  return (
    await Promise.all(
      chunk(uniqueSeqs, D1_MAX_IN_PARAMS - 1).map((batch) =>
        db
          .select({
            id: communityMessage.id,
            channelId: communityMessage.channelId,
            seq: communityMessage.seq,
          })
          .from(communityMessage)
          .where(and(eq(communityMessage.channelId, channelId), inArray(communityMessage.seq, batch))),
      ),
    )
  ).flat();
}

export async function getFirstPeerMessageAfterSeq(
  db: Database,
  target: { channelId: string; viewerId: string; afterSeq: number; throughSeq: number },
): Promise<CommunityMessagePosition | null> {
  const rows = await db
    .select({ id: communityMessage.id, channelId: communityMessage.channelId, seq: communityMessage.seq, authorId: communityMessage.authorId })
    .from(communityMessage)
    .where(and(
      eq(communityMessage.channelId, target.channelId),
      sql`COALESCE(${communityMessage.type}, 'default') != 'system'`,
      ne(communityMessage.authorId, target.viewerId),
      gt(communityMessage.seq, target.afterSeq),
      lte(communityMessage.seq, target.throughSeq),
    ))
    .orderBy(asc(communityMessage.seq))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Channel-scoped identity lookup for operations that address a message but do
 * not project it. In particular, blocked-DM mark cleanup must not hydrate
 * unreadable message content into the process just to resolve its id.
 */
export async function getMessageIdentityByChannelAndSeq(
  db: Database,
  target: { channelId: string },
  seq: number
): Promise<{ id: string; channelId: string } | null> {
  const rows = await db
    .select({
      id: communityMessage.id,
      channelId: communityMessage.channelId,
    })
    .from(communityMessage)
    .where(and(eq(communityMessage.channelId, target.channelId), eq(communityMessage.seq, seq)));
  return rows[0] ?? null;
}

/**
 * Lean by-id lookup for the unread-wake rebuild path
 * (`buildUnreadWakeCommand`, plan §8/minimal-wake-queue-unread-notice). NO
 * author join and NO message-body selection — a missing/deleted author row
 * must not make an otherwise-real message look missing, and the wake
 * command never carries message content (the daemon prompts `inbox pull`).
 */
export async function getWakeMessageScopeById(
  db: Database,
  messageId: string
): Promise<{
  id: string;
  seq: number;
  authorId: string;
  channelId: string;
} | null> {
  const rows = await db
    .select({
      id: communityMessage.id,
      seq: communityMessage.seq,
      authorId: communityMessage.authorId,
      channelId: communityMessage.channelId,
    })
    .from(communityMessage)
    .where(eq(communityMessage.id, messageId))
    .limit(1);
  return rows[0] ?? null;
}

export async function getMessage(db: Database, messageId: string) {
  const rows = await db
    .select({
      ...messageProjection,
      seq: communityMessage.seq,
      friendshipId: communityMessage.friendshipId,
      authorEmail: user.email,
    })
    .from(communityMessage)
    .innerJoin(user, eq(communityMessage.authorId, user.id))
    .where(eq(communityMessage.id, messageId));
  const row = rows[0];
  if (!row) return null;
  return parseEmbeds(row);
}

/**
 * Delivery-only optimistic correlation field. Kept out of the general
 * `getMessage` projection so unrelated readers cannot accidentally expose a
 * sender nonce; the committed-message dispatcher is the sole consumer.
 */
export async function getMessageClientNonceForDelivery(
  db: Database,
  messageId: string,
): Promise<string | null> {
  const rows = await db
    .select({ clientNonce: communityMessage.clientNonce })
    .from(communityMessage)
    .where(eq(communityMessage.id, messageId))
    .limit(1);
  return rows[0]?.clientNonce ?? null;
}

/**
 * Idempotency lookup for the message-send dedup path (mutation-idempotency
 * plan). Returns the message this author already committed under `nonce`, or
 * null if none. Backed by the partial
 * unique index `uq_message_author_client_nonce (author_id, client_nonce)`.
 */
export async function getMessageByAuthorAndNonce(
  db: Database,
  authorId: string,
  nonce: string
) {
  const rows = await db
    .select({
      ...messageProjection,
      seq: communityMessage.seq,
      clientNonce: communityMessage.clientNonce,
      authorEmail: user.email,
    })
    .from(communityMessage)
    .innerJoin(user, eq(communityMessage.authorId, user.id))
    .where(
      and(
        eq(communityMessage.authorId, authorId),
        eq(communityMessage.clientNonce, nonce)
      )
    )
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return parseEmbeds(row);
}

/**
 * Every message stamped with `friendshipId` (approval-card DMs), with the two
 * access-member peer user ids of the DM channel it lives on. Backs the
 * `channel:message_updated` fanout on approve/deny/supersede/accept — the
 * caller emits one event per referencing message to each DM peer so both
 * first-hop and second-hop cards (J3) rehydrate without a refetch. Small result
 * set (≤2 in practice). Only DM-scoped card messages are ever stamped.
 */
export async function listMessagesReferencingFriendship(
  db: Database,
  friendshipId: string
): Promise<Array<{ messageId: string; channelId: string; peerUserIds: string[] }>> {
  const msgRows = await db
    .select({
      messageId: communityMessage.id,
      channelId: communityMessage.channelId,
    })
    .from(communityMessage)
    .where(eq(communityMessage.friendshipId, friendshipId));
  if (msgRows.length === 0) return [];

  const channelIds = [...new Set(msgRows.map((r) => r.channelId))];
  const memberRows = await db
    .select({
      channelId: communityChannelMember.channelId,
      userId: communityChannelMember.userId,
    })
    .from(communityChannelMember)
    .where(
      and(
        inArray(communityChannelMember.channelId, channelIds),
        eq(communityChannelMember.relation, "access")
      )
    );
  const peersByChannel = new Map<string, string[]>();
  for (const m of memberRows) {
    const list = peersByChannel.get(m.channelId) ?? [];
    list.push(m.userId);
    peersByChannel.set(m.channelId, list);
  }

  return msgRows.map((r) => ({
    messageId: r.messageId,
    channelId: r.channelId,
    peerUserIds: peersByChannel.get(r.channelId) ?? [],
  }));
}

export type MessageScope = { channelId: string };

function scopeCondition(scope: MessageScope) {
  return eq(communityMessage.channelId, scope.channelId);
}

/**
 * Scope-first single-message lookup — `WHERE id = ? AND channelId = ?`.
 * Callers resolving a reply-target preview must use
 * this instead of `getMessage` + a post-hoc `.filter()`: a message whose id a
 * client supplies (e.g. `replyToId`) must never resolve outside the current
 * channel, and folding the check into the WHERE clause makes that
 * impossible to accidentally drop in a future refactor (see AGENTS.md:
 * "scope the queries before, not check the ownership after").
 */
export async function getMessageInScope(db: Database, messageId: string, scope: MessageScope) {
  const rows = await db
    .select({
      ...messageProjection,
      authorEmail: user.email,
    })
    .from(communityMessage)
    .innerJoin(user, eq(communityMessage.authorId, user.id))
    .where(and(eq(communityMessage.id, messageId), scopeCondition(scope)));
  const row = rows[0];
  if (!row) return null;
  return parseEmbeds(row);
}

export async function getMessagesByIdsInScope(db: Database, ids: string[], scope: MessageScope) {
  return getMessagesByIdsInChannels(db, ids, [scope.channelId]);
}

export async function getMessagesByIdsInChannels(db: Database, ids: string[], channelIds: string[]) {
  if (ids.length === 0 || channelIds.length === 0) return [];
  // `ids` are the reply-target ids of a message page (up to ~200), so this
  // `inArray` is unbounded — chunk for D1's 100-param limit; no order/limit → concat.
  const rows = (
    await Promise.all(
      chunk([...new Set(channelIds)], Math.floor(D1_MAX_IN_PARAMS / 2)).flatMap((channels) =>
      chunk([...new Set(ids)], D1_MAX_IN_PARAMS - channels.length).map((batch) =>
        db
          .select({
            ...messageProjection,
            seq: communityMessage.seq,
            clientNonce: communityMessage.clientNonce,
            friendshipId: communityMessage.friendshipId,
            discriminator: user.discriminator,
            authorEmail: user.email,
          })
          .from(communityMessage)
          .innerJoin(user, eq(communityMessage.authorId, user.id))
          .where(and(inArray(communityMessage.id, batch), inArray(sql`+${communityMessage.channelId}`, channels)))
      ))
    )
  ).flat();
  return rows.map(parseEmbeds);
}

export async function getFirstMessageResourcesByChannelIds(db: Database, channelIds: string[]) {
  const uniqueIds = [...new Set(channelIds)];
  if (uniqueIds.length === 0) return [];
  const encodedChannelIds = JSON.stringify(uniqueIds);
  const targetChannelId = sql<string>`CAST(first_target.value AS TEXT)`;
  const first = db.select({
    channelId: targetChannelId.as("first_channel_id"),
    seq: sql<number | null>`(SELECT MIN(first_m.seq) FROM ${communityMessage} AS first_m WHERE first_m.channel_id = ${targetChannelId})`.as("first_seq"),
  })
    .from(sql`json_each(${encodedChannelIds}) AS first_target`).as("first_messages");
  const rows = await db.select({
    ...messageProjection,
    seq: communityMessage.seq,
    clientNonce: communityMessage.clientNonce,
  })
    .from(first).innerJoin(communityMessage, and(eq(communityMessage.channelId, first.channelId), eq(communityMessage.seq, first.seq)))
    .innerJoin(user, eq(user.id, communityMessage.authorId));
  return rows.map(parseEmbeds);
}

export async function listReplierUserIdsByReplyTargets(
  db: Database,
  channelId: string,
  replyToIds: readonly string[],
): Promise<Map<string, string[]>> {
  const uniqueIds = [...new Set(replyToIds.filter((id) => id.length > 0))];
  const result = new Map<string, string[]>();
  if (uniqueIds.length === 0) return result;
  const rows = (
    await Promise.all(
      chunk(uniqueIds, D1_MAX_IN_PARAMS - 1).map((batch) =>
        db
          .selectDistinct({
            replyToId: communityMessage.replyToId,
            authorId: communityMessage.authorId,
          })
          .from(communityMessage)
          .where(
            and(
              eq(communityMessage.channelId, channelId),
              inArray(communityMessage.replyToId, batch),
            ),
          ),
      ),
    )
  ).flat();
  for (const row of rows) {
    if (!row.replyToId) continue;
    const list = result.get(row.replyToId) ?? [];
    if (!list.includes(row.authorId)) list.push(row.authorId);
    result.set(row.replyToId, list);
  }
  return result;
}
