import { and, count, eq, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { nanoid } from "nanoid";
import { MAX_ATTACHMENTS_PER_MESSAGE, MENTION_KIND } from "../../constants/community";
import { DECISION_CARD_MESSAGE_TYPE } from "../decision-card";
import { hasWorkTurnEmbed } from "../work-turn-embed";
import { isStoredChannelType, type StoredChannelType } from "../../lib/community-roles";
import type { Database } from "../../db";
import { runAtomicBatch } from "../../db/batch";
import {
  accountChannelCursor,
  communityAttachment,
  communityChannel,
  communityChannelMember,
  communityMention,
  communityMessage,
  communityMessageAttachment,
  communityQuestionTodo,
  communityReadStateRevision,
  communityUserProfile,
  type MessageAuthorRole,
} from "../../db/community-schema";
import { user } from "../../db/schema";
import { attachmentReadableSql } from "../../db/queries/community/attachment";
import {
  isMessageClientNonceConflict,
  isMessageSeqConflict,
  parseInsertedAuthorProfile,
  type AuthorProfileQueryRow,
} from "../../db/queries/community/message-insert-helpers";
import { chunk, maxRowsPerInsert } from "../../db/queries/chunk";
import { buildAuthorCursorStatements } from "./cursor";
import { getChannelCaps } from "./channel-caps";
import type {
  KernelAppendMessageCommand,
  KernelAppendMessageResult,
  KernelMessageRecord,
} from "./types";

const KERNEL_MESSAGE_COLUMNS = {
  id: communityMessage.id,
  channelId: communityMessage.channelId,
  authorId: communityMessage.authorId,
  authorRole: communityMessage.authorRole,
  content: communityMessage.content,
  type: communityMessage.type,
  mentionType: communityMessage.mentionType,
  mentionIdsJson: communityMessage.mentionIdsJson,
  replyToId: communityMessage.replyToId,
  embeds: communityMessage.embeds,
  friendshipId: communityMessage.friendshipId,
  clientNonce: communityMessage.clientNonce,
  createdAt: communityMessage.createdAt,
  deletedAt: communityMessage.deletedAt,
  seq: communityMessage.seq,
} as const;

function serializeMentionIds(
  mentions: ReadonlyArray<{ userId: string; kind: string }> | undefined,
): string | null {
  if (!mentions || mentions.length === 0) return null;
  const ids = [
    ...new Set(
      mentions
        .filter((m) => m.kind === MENTION_KIND.MENTION && m.userId.length > 0)
        .map((m) => m.userId),
    ),
  ].sort();
  return ids.length > 0 ? JSON.stringify(ids) : null;
}

const WORK_TURN_NONCE_PREFIX = "srv:work-turn:";
const APPROVAL_CARD_TYPES = new Set([
  "bot_creation_request",
  "server_setup_request",
  "bot_trigger_request",
]);

function isApprovalCardType(type: string | null | undefined): boolean {
  return typeof type === "string" && APPROVAL_CARD_TYPES.has(type);
}

function isWorkTurnEmbed(embeds: string | null | undefined): boolean {
  if (!embeds || !embeds.includes('"work_turn"')) return false;
  try {
    const parsed: unknown = JSON.parse(embeds);
    return Array.isArray(parsed) && hasWorkTurnEmbed(parsed);
  } catch {
    return false;
  }
}

function inferAuthorRole(
  cmd: KernelAppendMessageCommand,
  channelType: StoredChannelType,
): MessageAuthorRole {
  if (cmd.authorRole) return cmd.authorRole;
  if (cmd.clientNonce?.startsWith(WORK_TURN_NONCE_PREFIX)) return "work_agent";
  if (
    channelType === "work_thread"
    && (isApprovalCardType(cmd.type) || isWorkTurnEmbed(cmd.embeds))
  ) {
    return "work_agent";
  }
  return "member";
}

function isSilentNoReplyWorkTurn(
  channelType: StoredChannelType,
  authorRole: MessageAuthorRole,
  content: string,
  msgType: string,
  attachmentCount: number,
): boolean {
  if (channelType !== "work_thread" || authorRole !== "work_agent") return false;
  if (isApprovalCardType(msgType) || msgType === DECISION_CARD_MESSAGE_TYPE || attachmentCount > 0) {
    return false;
  }
  const trimmed = content.replace(/^[ \t\n\r]+|[ \t\n\r]+$/g, "");
  return trimmed === "NO_REPLY" || trimmed === "`NO_REPLY`";
}

async function readChannelHeadForAppend(
  db: Database,
  channelId: string,
): Promise<{ type: StoredChannelType; lastSeq: number; archived: boolean } | null> {
  const [row] = await db
    .select({
      type: communityChannel.type,
      archived: communityChannel.archived,
      lastSeq: communityChannel.lastSeq,
    })
    .from(communityChannel)
    .where(eq(communityChannel.id, channelId))
    .limit(1);
  if (!row || !isStoredChannelType(row.type)) return null;
  return {
    type: row.type,
    lastSeq: row.lastSeq,
    archived: Boolean(row.archived),
  };
}

/**
 * Unified atomic message write pipeline (Verb 1).
 *
 * - Unaligned sends (`expectedSeq === undefined`): single-batch atomic `last_seq = last_seq + 1`
 *   with ZERO read-then-CAS retries even under concurrent same-channel bursts.
 * - Aligned sends (`expectedSeq !== undefined`): strict atomic CAS guard returning
 *   `{ kind: "unaligned" }` on drift.
 */
export async function appendMessage(
  db: Database,
  cmd: KernelAppendMessageCommand,
): Promise<KernelAppendMessageResult> {
  const findNonceReplay = async (): Promise<KernelAppendMessageResult | null> => {
    if (!cmd.clientNonce) return null;
    const [existing] = await db
      .select(KERNEL_MESSAGE_COLUMNS)
      .from(communityMessage)
      .where(
        and(
          eq(communityMessage.authorId, cmd.authorId),
          eq(communityMessage.clientNonce, cmd.clientNonce),
        ),
      )
      .limit(1);
    if (!existing) return null;
    return existing.channelId === cmd.channelId
      ? { kind: "idempotent_replay", message: existing }
      : {
          kind: "nonce_conflict",
          existingChannelId: existing.channelId,
          existingMessageId: existing.id,
        };
  };
  if (cmd.clientNonce && !cmd.skipNoncePrecheck) {
    const replay = await findNonceReplay();
    if (replay) return replay;
  }

  let channelType = cmd.channelType;
  let channelArchived = cmd.channelArchived;
  if (channelType !== undefined && !isStoredChannelType(channelType)) {
    throw new Error(`channel not found: ${cmd.channelId}`);
  }
  if (channelType === undefined) {
    const head = await readChannelHeadForAppend(db, cmd.channelId);
    if (!head) throw new Error(`channel not found: ${cmd.channelId}`);
    channelType = head.type;
    channelArchived = channelArchived ?? head.archived;
    if (cmd.expectedSeq !== undefined && head.lastSeq !== cmd.expectedSeq) {
      return { kind: "unaligned", expectedSeq: cmd.expectedSeq, currentSeq: head.lastSeq };
    }
  }

  const maxAttempts = cmd.expectedSeq === undefined ? 3 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await commitAppendBatch(db, cmd, channelType, Boolean(channelArchived), cmd.expectedSeq);
    } catch (error) {
      if (cmd.clientNonce && !cmd.rethrowNonceConflict && isMessageClientNonceConflict(error)) {
        const raced = await findNonceReplay();
        if (raced) return raced;
      }
      if (isMessageSeqConflict(error)) {
        if (cmd.expectedSeq !== undefined) {
          if (cmd.clientNonce && !cmd.rethrowNonceConflict) {
            const raced = await findNonceReplay();
            if (raced) return raced;
          }
          const latest = await readChannelHeadForAppend(db, cmd.channelId);
          return {
            kind: "unaligned",
            expectedSeq: cmd.expectedSeq,
            currentSeq: latest?.lastSeq ?? cmd.expectedSeq,
          };
        }
        if (attempt + 1 < maxAttempts) {
          await db
            .update(communityChannel)
            .set({
              lastSeq: sql<number>`MAX(
                ${communityChannel.lastSeq},
                COALESCE((
                  SELECT MAX(m.seq) FROM community_message m
                  WHERE m.channel_id = ${cmd.channelId}
                ), 0)
              )`,
            })
            .where(eq(communityChannel.id, cmd.channelId));
          continue;
        }
      }
      throw error;
    }
  }
  throw new Error(`failed to commit message seq for channel: ${cmd.channelId}`);
}

async function commitAppendBatch(
  db: Database,
  cmd: KernelAppendMessageCommand,
  channelType: StoredChannelType,
  channelArchived: boolean,
  alignedExpectedSeq: number | undefined,
): Promise<KernelAppendMessageResult> {
  const now = cmd.now ?? new Date().toISOString();
  const messageId = cmd.id ?? nanoid();
  const msgType = cmd.type ?? "default";
  const isSystem = msgType === "system" || msgType === "thread_created";
  const authorRole = inferAuthorRole(cmd, channelType);
  const mentionIdsJson = serializeMentionIds(cmd.mentions);
  const caps = getChannelCaps(channelType, cmd.channelIsPrivate === true);
  const shouldAdvanceAuthor = cmd.advanceAuthorRead !== false;

  const attachmentIds = cmd.attachmentIds ?? [];
  if (attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error("too many message attachments");
  }
  const requiredUploadScope =
    cmd.attachmentUploadScope === null
      ? undefined
      : (cmd.attachmentUploadScope ?? (cmd.authorKind === "bot" ? "bot" : undefined));
  const eligibleAttachments = (ids: string[]) =>
    db
      .select({ value: count() })
      .from(communityAttachment)
      .where(
        and(
          inArray(communityAttachment.id, ids),
          requiredUploadScope
            ? attachmentReadableSql(db, cmd.authorId, {
                excludeDmExceptChannelId: cmd.channelId,
                ownUploadScope: requiredUploadScope,
              })
            : and(
                attachmentReadableSql(db, cmd.authorId),
                ne(communityAttachment.uploadScope, "remote_clone"),
              )!,
        ),
      );
  const checkedContent =
    attachmentIds.length === 0
      ? cmd.content
      : sql<string>`CASE WHEN (${eligibleAttachments(attachmentIds)}) = ${attachmentIds.length} THEN ${cmd.content} ELSE NULL END`;

  const claimedLastSeq: SQL<number> =
    alignedExpectedSeq !== undefined
      ? sql<number>`CASE WHEN ${communityChannel.lastSeq} = ${alignedExpectedSeq} THEN ${alignedExpectedSeq + 1} ELSE NULL END`
      : sql<number>`${communityChannel.lastSeq} + 1`;
  const seqExpr: SQL<number> =
    alignedExpectedSeq !== undefined
      ? sql<number>`${alignedExpectedSeq + 1}`
      : sql<number>`(SELECT c.last_seq FROM community_channel c WHERE c.id = ${cmd.channelId})`;
  const prevSeqExpr: SQL<number> =
    alignedExpectedSeq !== undefined
      ? sql<number>`${alignedExpectedSeq}`
      : sql<number>`MAX(0, (SELECT c.last_seq FROM community_channel c WHERE c.id = ${cmd.channelId}) - 1)`;

  const statements: BatchItem<"sqlite">[] = [];

  // 1. Atomic seq claim directly on community_channel (0 CAS retries for unaligned sends; strict CAS for aligned sends).
  const headIndex = statements.length;
  statements.push(
    db
      .update(communityChannel)
      .set({
        lastSeq: claimedLastSeq,
        messageCount: sql<number>`COALESCE(${communityChannel.messageCount}, 0) + 1`,
        ...(isSystem
          ? {}
          : {
              lastVisibleSeq:
                alignedExpectedSeq !== undefined
                  ? sql<number>`MAX(${communityChannel.lastVisibleSeq}, ${alignedExpectedSeq + 1})`
                  : claimedLastSeq,
              lastMessageAt: now,
            }),
      })
      .where(eq(communityChannel.id, cmd.channelId))
      .returning({
        lastSeq: communityChannel.lastSeq,
        lastVisibleSeq: communityChannel.lastVisibleSeq,
        lastMessageAt: communityChannel.lastMessageAt,
        messageCount: communityChannel.messageCount,
      }),
  );

  // 2. Insert message using atomically claimed seq.
  const insertMsgIndex = statements.length;
  statements.push(
    db
      .insert(communityMessage)
      .values({
        id: messageId,
        authorId: cmd.authorId,
        authorRole,
        content: checkedContent,
        channelId: cmd.channelId,
        type: msgType,
        mentionType: cmd.mentionType ?? null,
        mentionIdsJson,
        replyToId: cmd.replyToId ?? null,
        embeds: cmd.embeds ?? null,
        friendshipId: cmd.friendshipId ?? null,
        clientNonce: cmd.clientNonce ?? null,
        createdAt: now,
        seq: seqExpr,
      })
      .returning(KERNEL_MESSAGE_COLUMNS),
  );

  let authorProfileIndex = -1;
  if (cmd.includeAuthorProfile) {
    authorProfileIndex = statements.length;
    statements.push(
      db
        .select({
          id: user.id,
          name: user.name,
          email: user.email,
          discriminator: user.discriminator,
          image: user.image,
          avatarVersion: user.avatarVersion,
          isBot: user.isBot,
          ownerUserId: user.ownerUserId,
          profileUserId: communityUserProfile.userId,
          aboutMe: communityUserProfile.aboutMe,
          bannerColor: communityUserProfile.bannerColor,
          statusEmoji: communityUserProfile.statusEmoji,
          statusText: communityUserProfile.statusText,
        })
        .from(user)
        .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
        .where(eq(user.id, cmd.authorId))
        .limit(1),
    );
  }

  let revisionIndex = -1;
  if (shouldAdvanceAuthor) {
    if (cmd.authorKind === "human") {
      revisionIndex = statements.length;
      statements.push(
        db
          .insert(communityReadStateRevision)
          .values({ userId: cmd.authorId, revision: 1, fullSyncRevision: 0 })
          .onConflictDoUpdate({
            target: communityReadStateRevision.userId,
            set: { revision: sql`${communityReadStateRevision.revision} + 1` },
          })
          .returning({ revision: communityReadStateRevision.revision }),
      );
    }
    statements.push(...buildAuthorCursorStatements(db, cmd, { messageId, seqExpr, now, caps }));
  }

  const participantReturnIndices: number[] = [];
  for (const batch of chunk([...(cmd.participants ?? [])], maxRowsPerInsert(8))) {
    statements.push(
      db
        .insert(accountChannelCursor)
        .values(
          batch.map((p) => ({
            accountId: p.userId,
            channelId: cmd.channelId,
            participating: 1,
            floorSeq:
              p.floorSeq !== undefined
                ? p.floorSeq
                : caps.usesFloorSeqOnJoin
                  ? prevSeqExpr
                  : 0,
            readSeq: 0,
            hasUnread: 0,
            updatedRev: 0,
          })),
        )
        .onConflictDoUpdate({
          target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
          set: {
            participating: 1,
            floorSeq: sql`excluded.floor_seq`,
          },
          setWhere: eq(accountChannelCursor.participating, 0),
        })
        .returning({ userId: accountChannelCursor.accountId }),
    );
    participantReturnIndices.push(statements.length);
    statements.push(
      db
        .insert(communityChannelMember)
        .values(
          batch.map((p) => ({
            channelId: cmd.channelId,
            userId: p.userId,
            relation: "notify",
            source: p.source,
          })),
        )
        .onConflictDoNothing({
          target: [
            communityChannelMember.channelId,
            communityChannelMember.userId,
            communityChannelMember.relation,
          ],
        })
        .returning({ userId: communityChannelMember.userId }),
    );
  }

  if (
    caps.maintainHasUnread &&
    !isSystem &&
    !channelArchived &&
    !cmd.isArchivedForumPost &&
    !isSilentNoReplyWorkTurn(channelType, authorRole, cmd.content, msgType, attachmentIds.length)
  ) {
    const includeSelfInWorkThread =
      caps.supportsWorkAgentRole &&
      (authorRole === "work_agent" || isApprovalCardType(msgType));
    statements.push(
      db
        .update(accountChannelCursor)
        .set({ hasUnread: 1 })
        .where(
          and(
            eq(accountChannelCursor.channelId, cmd.channelId),
            eq(accountChannelCursor.participating, 1),
            eq(accountChannelCursor.hasUnread, 0),
            sql`MAX(${accountChannelCursor.readSeq}, ${accountChannelCursor.floorSeq}) < ${seqExpr}`,
            ...(channelType === "thread"
              ? [
                  sql`NOT EXISTS (
                    SELECT 1 FROM community_channel c_arch
                    INNER JOIN community_message_tag t_arch
                      ON t_arch.message_id = c_arch.parent_message_id AND t_arch.tag = 'archived'
                    WHERE c_arch.id = ${cmd.channelId} AND c_arch.parent_message_id IS NOT NULL
                  )`,
                ]
              : []),
            ...(includeSelfInWorkThread ? [] : [ne(accountChannelCursor.accountId, cmd.authorId)]),
          ),
        ),
    );
  }

  if (attachmentIds.length > 0) {
    statements.push(
      db
        .insert(communityMessageAttachment)
        .values(
          attachmentIds.map((attachmentId, position) => ({
            messageId,
            attachmentId,
            position,
          })),
        ),
    );
  }

  if (cmd.forumThread) {
    const participants = [...new Set(cmd.forumThread.participantIds ?? [cmd.authorId])];
    statements.push(
      db.insert(communityChannel).values({
        id: cmd.forumThread.id,
        serverId: cmd.forumThread.serverId,
        parentChannelId: cmd.channelId,
        parentMessageId: messageId,
        name: cmd.forumThread.name,
        type: "thread",
        topic: "",
        creatorId: cmd.forumThread.creatorId ?? cmd.authorId,
        createdAt: now,
      }),
      db.insert(accountChannelCursor).values(participants.map((accountId) => ({
        accountId, channelId: cmd.forumThread!.id, participating: 1, floorSeq: 0, readSeq: 0, hasUnread: 0, updatedRev: 0,
      }))).onConflictDoNothing(),
      db.insert(communityChannelMember).values(participants.map((userId) => ({
        channelId: cmd.forumThread!.id, userId, relation: "notify", source: userId === cmd.authorId ? "spoke" : "added",
      }))).onConflictDoNothing(),
    );
  }
  if (cmd.extraStatements?.length) statements.push(...cmd.extraStatements);
  for (const batch of chunk([...(cmd.mentions ?? [])], maxRowsPerInsert(8))) {
    statements.push(
      db.insert(communityMention).values(
        batch.map((m) => ({
          messageId,
          channelId: cmd.channelId,
          messageSeq: seqExpr,
          createdAt: now,
          userId: m.userId,
          kind: m.kind,
        })),
      ),
    );
  }
  const questionAssignees =
    msgType === DECISION_CARD_MESSAGE_TYPE
      ? [...new Set((cmd.questionAssigneeUserIds ?? []).filter((id) => id !== cmd.authorId))]
      : [];
  for (const batch of chunk(questionAssignees, maxRowsPerInsert(6))) {
    statements.push(
      db
        .insert(communityQuestionTodo)
        .values(
          batch.map((userId) => ({
            userId,
            messageId,
            channelId: cmd.channelId,
            createdAt: now,
            dismissedAt: null,
            answeredAt: null,
          })),
        )
        .onConflictDoNothing({
          target: [communityQuestionTodo.userId, communityQuestionTodo.messageId],
        }),
    );
  }
  if (cmd.replyToId && msgType !== "system") {
    statements.push(
      db
        .update(communityQuestionTodo)
        .set({ answeredAt: now })
        .where(
          and(
            eq(communityQuestionTodo.userId, cmd.authorId),
            eq(communityQuestionTodo.messageId, cmd.replyToId),
            eq(communityQuestionTodo.channelId, cmd.channelId),
            isNull(communityQuestionTodo.answeredAt),
          ),
        ),
    );
  }

  const results = await runAtomicBatch(db, statements);
  const headRow = (
    results[headIndex] as Array<{
      lastSeq: number;
      lastVisibleSeq: number;
      lastMessageAt: string | null;
      messageCount: number | null;
    }>
  )[0];
  const msg = (results[insertMsgIndex] as KernelMessageRecord[])[0];
  if (!headRow || !msg) throw new Error(`channel not found: ${cmd.channelId}`);
  const revision =
    revisionIndex >= 0
      ? ((results[revisionIndex] as Array<{ revision: number }>)[0]?.revision ?? null)
      : null;
  const authorProfile =
    authorProfileIndex >= 0
      ? parseInsertedAuthorProfile(results[authorProfileIndex] as AuthorProfileQueryRow[] | undefined)
      : undefined;
  const joinedParticipantUserIds = participantReturnIndices.flatMap((idx) =>
    ((results[idx] as Array<{ userId: string }>) ?? []).map((r) => r.userId),
  );
  return {
    kind: "committed",
    message: msg,
    channelHead: {
      lastSeq: headRow.lastSeq,
      lastVisibleSeq: headRow.lastVisibleSeq,
      lastMessageAt: headRow.lastMessageAt,
      messageCount: headRow.messageCount ?? 0,
    },
    readStateRevision: revision,
    ...(joinedParticipantUserIds.length > 0 ? { joinedParticipantUserIds } : {}),
    ...(authorProfile ? { authorProfile } : {}),
    ...(cmd.forumThread
      ? { createdThread: { id: cmd.forumThread.id, name: cmd.forumThread.name, createdAt: now } }
      : {}),
  };
}
