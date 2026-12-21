import { eq, and, exists, gt, gte, notExists, or, sql, type SQL } from "drizzle-orm";
import { chunk } from "../chunk";
import {
  communityMention,
  communityMessage,
  communityReadState,
  communityReadStateRevision,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatchDynamic } from "../../batch";
import {
  getLatestMessagesByChannelIds,
  getMessageByChannelAndSeq,
} from "./message";
import { listDMs } from "./dm";
import { listGroupDmChannelIdsForUser } from "./group-dm";
import { listParticipatingThreadIdsByParentIds } from "./thread";
import { listActiveWorkThreadChannelIdsForOwner } from "./work-thread-attention";
import {
  markManyChannelMentionsReadBuilder,
  unreadAnyChannelMentionThroughSeqCondition,
} from "./mention";

/**
 * # Community read-state invariant
 *
 * A row in `communityReadState` means "user U has read up to and including
 * this specific message." Therefore, whenever a row exists:
 *
 *     lastReadMessageId IS NOT NULL
 *     AND lastReadAt === getMessage(lastReadMessageId).createdAt
 *
 * `lastReadAt` and `lastReadSeq` identify the same message as
 * `lastReadMessageId`. Unread predicates use seq; the timestamp remains the
 * message timestamp, never the time of the read action.
 *
 * Mark-read and destructive pointer repair must preserve this alignment.
 * To erase a pointer, delete the row; do not write a synthetic now/null pair.
 */

function buildTargetFilter(data: { userId: string; channelId: string }) {
  return and(
    eq(communityReadState.userId, data.userId),
    eq(communityReadState.channelId, data.channelId)
  )!;
}

export function readStateAdvancesCondition(
  db: Database,
  data: { userId: string; channelId: string; targetSeq: number },
  guard?: SQL<unknown>,
): SQL<unknown> {
  const advances = notExists(
    db
      .select({ one: sql<number>`1` })
      .from(communityReadState)
      .where(
        and(
          eq(communityReadState.userId, data.userId),
          eq(communityReadState.channelId, data.channelId),
          gte(communityReadState.lastReadSeq, data.targetSeq)
        )
      )
  );
  return guard ? and(guard, advances)! : advances;
}

export type ReadStateAdvanceTarget = {
  channelId: string;
  targetSeq: number;
};

/**
 * Set-based sibling for mass read-state mutations.
 *
 * D1 limits one SQL statement to 100 bound variables. Building one
 * `readStateAdvancesCondition` per channel and joining them with `OR` makes
 * the revision statement grow by three binds per target, even though the
 * sibling read-state upserts are separate statements in the same batch.
 * Encode the target set in one JSON bind instead, then correlate each JSON
 * row against the durable read state. The explicit INTEGER cast is
 * load-bearing: JSON extraction must compare seq numerically, never by its
 * textual representation.
 */
export function readStateAdvancesAnyTargetCondition(
  db: Database,
  userId: string,
  targets: readonly ReadStateAdvanceTarget[],
): SQL<unknown> {
  const encodedTargets = JSON.stringify(
    targets.map(({ channelId, targetSeq }) => [channelId, targetSeq]),
  );
  const targetChannelId = sql<string>`CAST(json_extract(read_target.value, '$[0]') AS TEXT)`;
  const targetSeq = sql<number>`CAST(json_extract(read_target.value, '$[1]') AS INTEGER)`;

  return exists(
    db
      .select({ one: sql<number>`1` })
      .from(sql`json_each(${encodedTargets}) AS read_target`)
      .where(
        notExists(
          db
            .select({ one: sql<number>`1` })
            .from(communityReadState)
            .where(
              and(
                eq(communityReadState.userId, userId),
                eq(communityReadState.channelId, targetChannelId),
                gte(communityReadState.lastReadSeq, targetSeq),
              ),
            ),
        ),
      ),
  );
}

export type CanonicalReadTarget = {
  id: string;
  channelId: string;
  createdAt: string;
  seq: number;
};

export function canonicalReadTargetExistsCondition(
  db: Database,
  target: CanonicalReadTarget,
): SQL<unknown> {
  return exists(
    db
      .select({ one: sql<number>`1` })
      .from(communityMessage)
      .where(and(
        eq(communityMessage.id, target.id),
        eq(communityMessage.channelId, target.channelId),
        eq(communityMessage.createdAt, target.createdAt),
        eq(communityMessage.seq, target.seq),
      )),
  );
}

/**
 * Canonical batchable channel/DM read-state upsert.
 *
 * INVARIANT: lastReadAt === message.createdAt AND lastReadMessageId = message.id
 *
 * The caller passes the target message row (id + createdAt), never a bare
 * timestamp — that's how the invariant is enforced by construction. To mark
 * a channel/DM read "as of now" the caller must first resolve `getLatestMessage`
 * and, if it's null (empty channel), SKIP the write. This helper does not
 * accept an "unknown message" shape on purpose.
 *
 * Returns the Drizzle INSERT builder synchronously so it can be composed into
 * `db.batch([...])` alongside sibling writes (mention clear, for-you dismiss).
 *
 * `channelId` is the only scope; the upsert targets the plain unique
 * `(user_id, channel_id)`.
 */

export function markReadToMessageBuilder(
  db: Database,
  data: {
    userId: string;
    channelId: string;
    message: { id: string; createdAt: string; seq: number };
  }
) {
  const { userId, channelId, message } = data;

  return db
    .insert(communityReadState)
    .values({
      userId,
      channelId,
      lastReadAt: message.createdAt,
      lastReadMessageId: message.id,
      lastReadSeq: message.seq,
    })
    .onConflictDoUpdate({
      target: [communityReadState.userId, communityReadState.channelId],
      set: {
        lastReadAt: message.createdAt,
        lastReadMessageId: message.id,
        lastReadSeq: message.seq,
      },
      setWhere: sql`${communityReadState.lastReadSeq} < ${message.seq}`,
    });
}

/**
 * Route-facing guarded sibling. The candidate row is selected from the exact
 * canonical message inside the same D1 batch, so a target deleted after the
 * route's pre-read cannot be written back as an orphan cursor.
 */
export function markReadToExistingMessageBuilder(
  db: Database,
  data: {
    userId: string;
    channelId: string;
    message: CanonicalReadTarget;
  },
) {
  const { userId, channelId, message } = data;
  const selected = db
    .select({
      id: sql<string>`lower(hex(randomblob(16)))`.as("id"),
      userId: sql<string>`${userId}`.as("user_id"),
      channelId: communityMessage.channelId,
      lastReadAt: communityMessage.createdAt,
      lastReadMessageId: communityMessage.id,
      lastReadSeq: communityMessage.seq,
      revision: sql<number>`0`.as("revision"),
    })
    .from(communityMessage)
    .where(and(
      eq(communityMessage.id, message.id),
      eq(communityMessage.channelId, channelId),
      eq(communityMessage.createdAt, message.createdAt),
      eq(communityMessage.seq, message.seq),
    ))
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
}

export function advanceReadStateRevisionWhenBuilder(
  db: Database,
  userId: string,
  condition: SQL<unknown>
) {
  const selected = db
    .select({
      userId: sql<string>`${userId}`.as("user_id"),
      revision: sql<number>`1`.as("revision"),
      fullSyncRevision: sql<number>`0`.as("full_sync_revision"),
    })
    .from(user)
    .where(and(eq(user.id, userId), condition));
  return db
    .insert(communityReadStateRevision)
    .select(selected)
    .onConflictDoUpdate({
      target: communityReadStateRevision.userId,
      set: { revision: sql`${communityReadStateRevision.revision} + 1` },
    })
    .returning({ revision: communityReadStateRevision.revision });
}

export function advanceReadStateRevisionWhenAnyBuilder(
  db: Database,
  userId: string,
  conditions: [SQL<unknown>, SQL<unknown>, ...SQL<unknown>[]]
) {
  return advanceReadStateRevisionWhenBuilder(db, userId, or(...conditions)!);
}

export { advanceReadStateRevisionsForUsersBuilder } from "./read-state-revision";

export function accountReadStateRevisionBuilder(db: Database, userId: string) {
  return db
    .select({ revision: communityReadStateRevision.revision })
    .from(communityReadStateRevision)
    .where(eq(communityReadStateRevision.userId, userId))
    .limit(1);
}

export function accountReadStateRevisionMetaBuilder(db: Database, userId: string) {
  return db
    .select({
      revision: communityReadStateRevision.revision,
      fullSyncRevision: communityReadStateRevision.fullSyncRevision,
    })
    .from(communityReadStateRevision)
    .where(eq(communityReadStateRevision.userId, userId))
    .limit(1);
}

export function accountReadStateRowsBuilder(db: Database, userId: string) {
  return db
    .select({
      channelId: communityReadState.channelId,
      lastReadMessageId: communityReadState.lastReadMessageId,
      lastReadAt: communityReadState.lastReadAt,
      lastReadSeq: communityReadState.lastReadSeq,
    })
    .from(communityReadState)
    .where(eq(communityReadState.userId, userId));
}

export function accountReadStateDeltaRowsBuilder(
  db: Database,
  userId: string,
  sinceRevision: number,
) {
  return db
    .select({
      channelId: communityReadState.channelId,
      lastReadMessageId: communityReadState.lastReadMessageId,
      lastReadAt: communityReadState.lastReadAt,
      lastReadSeq: communityReadState.lastReadSeq,
    })
    .from(communityReadState)
    .where(
      and(
        eq(communityReadState.userId, userId),
        gt(communityReadState.revision, sinceRevision),
      ),
    );
}

export type AccountReadState = {
  channelId: string;
  lastReadMessageId: string | null;
  lastReadAt: string;
  lastReadSeq: number;
};

export type AccountReadStateSnapshot = {
  revision: number;
  readStates: AccountReadState[];
  mode?: "full" | "delta";
};

export type AccountReadStateRevisionByUser = {
  userId: string;
  revision: number;
};

export function resolveDeltaReadStateOrNull(
  revisionRows: ReadonlyArray<{ revision: number; fullSyncRevision: number }>,
  deltaRows: AccountReadState[],
  sinceRevision: number,
): AccountReadStateSnapshot | null {
  const revision = revisionRows[0]?.revision ?? 0;
  const fullSyncRevision = revisionRows[0]?.fullSyncRevision ?? 0;
  if (sinceRevision <= revision && sinceRevision >= fullSyncRevision) {
    return { revision, mode: "delta", readStates: deltaRows };
  }
  return null;
}

export async function getAccountReadStateSnapshot(
  db: Database,
  userId: string,
  opts?: { sinceRevision?: number },
): Promise<AccountReadStateSnapshot> {
  const sinceRevision = opts?.sinceRevision;
  if (
    sinceRevision !== undefined
    && Number.isSafeInteger(sinceRevision)
    && sinceRevision >= 0
  ) {
    const [revisionRows, deltaRows] = await db.batch([
      accountReadStateRevisionMetaBuilder(db, userId),
      accountReadStateDeltaRowsBuilder(db, userId, sinceRevision),
    ]) as unknown as [
      Array<{ revision: number; fullSyncRevision: number }>,
      AccountReadState[],
    ];
    const delta = resolveDeltaReadStateOrNull(revisionRows, deltaRows, sinceRevision);
    if (delta) return delta;
    const full = await getAccountReadStateSnapshot(db, userId);
    return { ...full, mode: "full" };
  }

  const revisionQuery = accountReadStateRevisionBuilder(db, userId);
  const readStatesQuery = accountReadStateRowsBuilder(db, userId);
  const [revisionRows, readStates] = await db.batch([
    revisionQuery,
    readStatesQuery,
  ]) as unknown as [
    Array<{ revision: number }>,
    AccountReadState[],
  ];
  return { revision: revisionRows[0]?.revision ?? 0, readStates };
}

export async function getChannelReadStateSnapshot(db: Database, target: { userId: string; channelId: string }) {
  const [revisionRows, readStates] = await db.batch([
    accountReadStateRevisionBuilder(db, target.userId),
    db.select({
      channelId: communityReadState.channelId,
      lastReadMessageId: communityReadState.lastReadMessageId,
      lastReadAt: communityReadState.lastReadAt,
      lastReadSeq: communityReadState.lastReadSeq,
    }).from(communityReadState).where(buildTargetFilter(target)).limit(1),
  ]) as unknown as [Array<{ revision: number }>, AccountReadState[]];
  return { revision: revisionRows[0]?.revision ?? 0, readState: readStates[0] ?? null };
}

export type ReadStateAdvance = {
  channelId: string;
  lastReadMessageId: string;
  lastReadAt: string;
  lastReadSeq: number;
};

export type ReadAllResult = {
  count: number;
  changed: boolean;
  revision: number;
};

async function getCurrentAccountReadStateRevision(
  db: Database,
  userId: string
): Promise<number> {
  const rows = await accountReadStateRevisionBuilder(db, userId);
  return rows[0]?.revision ?? 0;
}

export async function markReadToMessageWithRevision(
  db: Database,
  data: {
    userId: string;
    channelId: string;
    message: CanonicalReadTarget;
  },
): Promise<ReadAllResult> {
  const targetExists = canonicalReadTargetExistsCondition(db, data.message);
  const advances = readStateAdvancesCondition(db, {
    userId: data.userId,
    channelId: data.channelId,
    targetSeq: data.message.seq,
  }, targetExists);
  const results = await db.batch([
    advanceReadStateRevisionWhenBuilder(db, data.userId, advances),
    markReadToExistingMessageBuilder(db, data),
    accountReadStateRevisionBuilder(db, data.userId),
  ] as any) as unknown as unknown[][];
  const changed = (results[0] as Array<{ revision: number }>).length > 0;
  const revision = (results.at(-1) as Array<{ revision: number }> | undefined)?.[0]?.revision ?? 0;
  return { count: changed ? 1 : 0, changed, revision };
}

/**
 * INVARIANT: every row this writes satisfies
 * lastReadAt === message.createdAt AND lastReadMessageId = message.id.
 *
 * Mark every top-level channel the viewer's servers contain as read at that
 * channel's latest message. Empty channels are SKIPPED — no row inserted,
 * no row updated. Returns the number of channels that actually got a write.
 *
 * Semantics change from the pre-invariant version:
 * - Old: return `channelIds.length` (every reachable channel).
 * - New: return the count of channels that had at least one message. Empty
 *   channels stay empty in `communityReadState` because the invariant
 *   forbids `lastReadMessageId = null` rows.
 */
const MASS_MARK_READ_CHUNK_SIZE = 250;

function markManyReadToMessagesBuilder(
  db: Database,
  userId: string,
  messages: ReadonlyArray<{ id: string; channelId: string; createdAt: string; seq: number }>,
) {
  const encoded = JSON.stringify(
    messages.map((message) => [message.channelId, message.id, message.createdAt, message.seq]),
  );
  const targetChannelId = sql<string>`CAST(json_extract(mark_target.value, '$[0]') AS TEXT)`;
  const targetMessageId = sql<string>`CAST(json_extract(mark_target.value, '$[1]') AS TEXT)`;
  const targetCreatedAt = sql<string>`CAST(json_extract(mark_target.value, '$[2]') AS TEXT)`;
  const targetSeq = sql<number>`CAST(json_extract(mark_target.value, '$[3]') AS INTEGER)`;

  const selected = db
    .select({
      id: sql<string>`lower(hex(randomblob(16)))`.as("id"),
      userId: sql<string>`${userId}`.as("user_id"),
      channelId: targetChannelId.as("channel_id"),
      lastReadAt: targetCreatedAt.as("last_read_at"),
      lastReadMessageId: targetMessageId.as("last_read_message_id"),
      lastReadSeq: targetSeq.as("last_read_seq"),
      revision: sql<number>`0`.as("revision"),
    })
    .from(sql`json_each(${encoded}) AS mark_target`)
    .where(
      notExists(
        db
          .select({ one: sql<number>`1` })
          .from(communityReadState)
          .where(
            and(
              eq(communityReadState.userId, userId),
              eq(communityReadState.channelId, targetChannelId),
              gte(communityReadState.lastReadSeq, targetSeq),
            ),
          ),
      ),
    );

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
}

export async function markAllServerChannelsRead(
  db: Database,
  userId: string,
  visibleChannelIds: string[]
): Promise<ReadAllResult> {
  if (visibleChannelIds.length === 0) {
    return {
      count: 0,
      changed: false,
      revision: await getCurrentAccountReadStateRevision(db, userId),
    };
  }
  const channelIds = visibleChannelIds;

  const latest = await getLatestMessagesByChannelIds(db, channelIds);
  if (latest.length === 0) {
    return {
      count: 0,
      changed: false,
      revision: await getCurrentAccountReadStateRevision(db, userId),
    };
  }

  const statements = chunk(latest, MASS_MARK_READ_CHUNK_SIZE).map((batch) =>
    markManyReadToMessagesBuilder(db, userId, batch),
  );
  const effectCondition = readStateAdvancesAnyTargetCondition(
    db,
    userId,
    latest.map((message) => ({
      channelId: message.channelId,
      targetSeq: message.seq,
    })),
  );
  const results = await db.batch([
    advanceReadStateRevisionWhenBuilder(db, userId, effectCondition),
    ...statements,
    accountReadStateRevisionBuilder(db, userId),
  ] as any) as unknown as unknown[][];
  const changed = (results[0] as Array<{ revision: number }>).length > 0;
  const revision = (results.at(-1) as Array<{ revision: number }> | undefined)?.[0]?.revision ?? 0;

  return {
    count: latest.length,
    changed,
    revision,
  };
}

/**
 * DM sibling of `markAllServerChannelsRead`: mark every DM the viewer
 * participates in read at that DM channel's latest message. DMs are channels
 * now, so this resolves the viewer's DM channel ids (via `listDMs`) then reuses
 * the same channel mark-read path. Same invariant, monotone guard, and
 * "empty conversations are skipped" semantics.
 */
export async function markAllDmsRead(
  db: Database,
  userId: string
): Promise<ReadAllResult> {
  const [dms, groupDmIds, workThreadIds] = await Promise.all([
    listDMs(db, userId),
    listGroupDmChannelIdsForUser(db, userId),
    listActiveWorkThreadChannelIdsForOwner(db, userId),
  ]);
  const groupDmThreadIds = groupDmIds.length > 0
    ? await listParticipatingThreadIdsByParentIds(db, userId, groupDmIds)
    : [];
  const dmChannelIds = [...new Set([...dms.map((d) => d.id), ...groupDmIds, ...groupDmThreadIds, ...workThreadIds])];
  if (dmChannelIds.length === 0) {
    return {
      count: 0,
      changed: false,
      revision: await getCurrentAccountReadStateRevision(db, userId),
    };
  }
  return markAllServerChannelsRead(db, userId, dmChannelIds);
}

/**
 * The agent `ack` route's cursor-advance — one of two intentional writers of
 * `lastReadSeq` outside `createMessage`'s author-watermark upsert (design §4),
 * alongside notification-policy clears. Both paths advance the complete
 * read-state triple together. `Cursor = { channel, seq }` carries no message
 * id, so this first resolves
 * `(target, seq) → { id, createdAt }` via `getMessageByChannelAndSeq`, then
 * upserts all three of `lastReadSeq`/`lastReadMessageId`/`lastReadAt`
 * together — NEVER bump `lastReadSeq` alone, or the table's documented
 * invariant (`lastReadAt === getMessage(lastReadMessageId).createdAt`)
 * breaks for any row this touches.
 *
 * `MAX(existing, incoming)` semantics on the agent cursor, applied together:
 * if the resolved message's `seq` is not ahead of the row's current
 * `lastReadSeq`, the whole bump is a no-op; the existing pointer wins. Never
 * regress `lastReadSeq`, `lastReadMessageId`, and `lastReadAt` independently
 * of one another.
 *
 * Returns `null` if `seq` doesn't resolve to a real message in that scope
 * (caller returns 404/ignores per §7's `ack` route spec).
 */
export async function listMessagesByChannelAndSeqPairs(
  db: Database,
  pairs: ReadonlyArray<{ channelId: string; seq: number }>,
): Promise<Array<{ id: string; channelId: string; createdAt: string; seq: number }>> {
  const unique = new Map<string, [string, number]>();
  for (const pair of pairs) {
    if (!pair.channelId || !Number.isInteger(pair.seq) || pair.seq < 1) continue;
    const key = `${pair.channelId}\0${pair.seq}`;
    if (!unique.has(key)) unique.set(key, [pair.channelId, pair.seq]);
  }
  const list = [...unique.values()];
  if (list.length === 0) return [];
  const statements = chunk(list, MASS_MARK_READ_CHUNK_SIZE).map((batch) => {
    const encoded = JSON.stringify(batch);
    const targetChannelId = sql<string>`CAST(json_extract(msg_pair.value, '$[0]') AS TEXT)`;
    const targetSeq = sql<number>`CAST(json_extract(msg_pair.value, '$[1]') AS INTEGER)`;
    return db
      .select({
        id: communityMessage.id,
        channelId: communityMessage.channelId,
        createdAt: communityMessage.createdAt,
        seq: communityMessage.seq,
      })
      .from(sql`json_each(${encoded}) AS msg_pair`)
      .innerJoin(
        communityMessage,
        and(
          eq(communityMessage.channelId, targetChannelId),
          eq(communityMessage.seq, targetSeq),
        ),
      );
  });
  const batchResults = (await runBatchDynamic(db, statements)) as Array<
    Array<{ id: string; channelId: string; createdAt: string; seq: number }>
  >;
  return batchResults.flat();
}

export async function syncOwnerAckReadStateBatch(
  db: Database,
  userId: string,
  messages: ReadonlyArray<CanonicalReadTarget>,
): Promise<{ changed: boolean; revision: number; changedChannelIds: string[] }> {
  if (messages.length === 0) {
    return { changed: false, revision: 0, changedChannelIds: [] };
  }
  const maxByChannel = new Map<string, CanonicalReadTarget>();
  for (const message of messages) {
    if (!message.channelId || !message.id || !Number.isInteger(message.seq) || message.seq < 1) {
      continue;
    }
    const existing = maxByChannel.get(message.channelId);
    if (!existing || message.seq > existing.seq) {
      maxByChannel.set(message.channelId, message);
    }
  }
  const deduped = [...maxByChannel.values()];
  if (deduped.length === 0) {
    return { changed: false, revision: 0, changedChannelIds: [] };
  }
  const targetPairs = deduped.map((target) => ({
    channelId: target.channelId,
    targetSeq: target.seq,
  }));
  const readAdvances = readStateAdvancesAnyTargetCondition(db, userId, targetPairs);
  const mentionAdvances = unreadAnyChannelMentionThroughSeqCondition(db, userId, targetPairs);
  const readStatements = chunk(deduped, MASS_MARK_READ_CHUNK_SIZE).map((batch) =>
    markManyReadToMessagesBuilder(db, userId, batch).returning({
      channelId: communityReadState.channelId,
    }),
  );
  const mentionStatements = chunk(targetPairs, MASS_MARK_READ_CHUNK_SIZE).map((batch) =>
    markManyChannelMentionsReadBuilder(db, userId, batch).returning({
      channelId: communityMention.channelId,
    }),
  );
  const results = (await db.batch([
    advanceReadStateRevisionWhenAnyBuilder(db, userId, [readAdvances, mentionAdvances]),
    ...readStatements,
    ...mentionStatements,
    accountReadStateRevisionBuilder(db, userId),
  ] as any)) as unknown as unknown[][];
  const changed = ((results[0] as Array<{ revision: number }> | undefined)?.length ?? 0) > 0;
  const changedChannelSet = new Set<string>();
  const mutationSlice = results.slice(1, 1 + readStatements.length + mentionStatements.length);
  for (const rows of mutationSlice) {
    for (const row of (rows as Array<{ channelId: string | null }> | undefined) ?? []) {
      if (row.channelId) changedChannelSet.add(row.channelId);
    }
  }
  const revision =
    (results.at(-1) as Array<{ revision: number }> | undefined)?.[0]?.revision ?? 0;
  return { changed, revision, changedChannelIds: [...changedChannelSet] };
}

export async function bumpReadCursorsBatch(
  db: Database,
  userId: string,
  messages: ReadonlyArray<{ id: string; channelId: string; createdAt: string; seq: number }>,
): Promise<void> {
  if (messages.length === 0) return;
  const maxByChannel = new Map<
    string,
    { id: string; channelId: string; createdAt: string; seq: number }
  >();
  for (const message of messages) {
    if (!message.channelId || !message.id || !Number.isInteger(message.seq) || message.seq < 1) {
      continue;
    }
    const existing = maxByChannel.get(message.channelId);
    if (!existing || message.seq > existing.seq) {
      maxByChannel.set(message.channelId, message);
    }
  }
  const deduped = [...maxByChannel.values()];
  if (deduped.length === 0) return;
  const statements = chunk(deduped, MASS_MARK_READ_CHUNK_SIZE).map((batch) =>
    markManyReadToMessagesBuilder(db, userId, batch),
  );
  await runBatchDynamic(db, statements);
}

export async function bumpReadCursor(
  db: Database,
  userId: string,
  target: { channelId: string },
  seq: number
): Promise<{ id: string; createdAt: string; seq: number } | null> {
  const [message, existing] = await Promise.all([
    getMessageByChannelAndSeq(db, target, seq),
    getReadState(db, { userId, ...target }),
  ]);
  if (!message) return null;

  // MAX semantics: if the resolved seq is not ahead of what's already
  // recorded, this is a no-op — never regress any of the three fields.
  if (existing && existing.lastReadSeq >= seq && existing.lastReadMessageId) {
    return { id: existing.lastReadMessageId!, createdAt: existing.lastReadAt, seq: existing.lastReadSeq };
  }

  await db
    .insert(communityReadState)
    .values({
      userId,
      channelId: target.channelId,
      lastReadAt: message.createdAt,
      lastReadMessageId: message.id,
      lastReadSeq: seq,
    })
    .onConflictDoUpdate({
      target: [communityReadState.userId, communityReadState.channelId],
      set: { lastReadAt: message.createdAt, lastReadMessageId: message.id, lastReadSeq: seq },
      setWhere: sql`${communityReadState.lastReadSeq} < ${seq}`,
    });

  return { id: message.id, createdAt: message.createdAt, seq };
}

export function channelReadStateBuilder(
  db: Database,
  userId: string,
  channelId: string,
) {
  return db
    .select({
      channelId: communityReadState.channelId,
      lastReadMessageId: communityReadState.lastReadMessageId,
      lastReadAt: communityReadState.lastReadAt,
      lastReadSeq: communityReadState.lastReadSeq,
    })
    .from(communityReadState)
    .where(buildTargetFilter({ userId, channelId }))
    .limit(1);
}

export async function getReadState(
  db: Database,
  data: {
    userId: string;
    channelId: string;
  }
) {
  const rows = await db
    .select()
    .from(communityReadState)
    .where(buildTargetFilter(data));
  return rows[0] ?? null;
}
