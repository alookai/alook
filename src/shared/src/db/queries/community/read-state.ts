import { eq, and, exists, gt, gte, isNotNull, notExists, or, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { chunk } from "../chunk";
import {
  accountChannelCursor,
  communityMention,
  communityMessage,
  communityReadStateRevision,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatchDynamic } from "../../batch";
import { markManyKernelCursorsBuilder } from "../../../community/kernel/cursor";
import { getLatestMessagesByChannelIds } from "./message";
import { listDMs } from "./dm";
import { listGroupDmChannelIdsForUser } from "./group-dm";
import { listParticipatingThreadIdsByParentIds } from "./thread";
import { listActiveWorkThreadChannelIdsForOwner } from "./work-thread-attention";
import {
  markManyChannelMentionsReadBuilder,
  unreadAnyChannelMentionThroughSeqCondition,
} from "./mention";

export type ReadStateAdvanceTarget = { channelId: string; targetSeq: number };
export type CanonicalReadTarget = { id: string; channelId: string; createdAt: string; seq: number };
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
export type AccountReadStateRevisionByUser = { userId: string; revision: number };
export type ReadStateAdvance = {
  channelId: string;
  lastReadMessageId: string;
  lastReadAt: string;
  lastReadSeq: number;
};
export type ReadAllResult = { count: number; changed: boolean; revision: number };

const MASS_MARK_READ_CHUNK_SIZE = 250;

function readStateAdvancesAnyTargetCondition(
  db: Database,
  userId: string,
  targets: readonly ReadStateAdvanceTarget[],
): SQL<unknown> {
  const encoded = JSON.stringify(targets.map(({ channelId, targetSeq }) => [channelId, targetSeq]));
  const targetChannelId = sql<string>`CAST(json_extract(read_target.value, '$[0]') AS TEXT)`;
  const targetSeq = sql<number>`CAST(json_extract(read_target.value, '$[1]') AS INTEGER)`;
  return exists(
    db
      .select({ one: sql<number>`1` })
      .from(sql`json_each(${encoded}) AS read_target`)
      .where(
        notExists(
          db
            .select({ one: sql<number>`1` })
            .from(accountChannelCursor)
            .where(
              and(
                eq(accountChannelCursor.accountId, userId),
                eq(accountChannelCursor.channelId, targetChannelId),
                gte(accountChannelCursor.readSeq, targetSeq),
              ),
            ),
        ),
      ),
  );
}

export function advanceReadStateRevisionWhenBuilder(
  db: Database,
  userId: string,
  condition: SQL<unknown>,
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

export { advanceReadStateRevisionsForUsersBuilder } from "./read-state-revision";

export const accountReadStateRevisionBuilder = (db: Database, userId: string) =>
  db
    .select({ revision: communityReadStateRevision.revision })
    .from(communityReadStateRevision)
    .where(eq(communityReadStateRevision.userId, userId))
    .limit(1);

export const accountReadStateRevisionMetaBuilder = (db: Database, userId: string) =>
  db
    .select({
      revision: communityReadStateRevision.revision,
      fullSyncRevision: communityReadStateRevision.fullSyncRevision,
    })
    .from(communityReadStateRevision)
    .where(eq(communityReadStateRevision.userId, userId))
    .limit(1);

export const accountReadStateColumns = () => ({
  channelId: accountChannelCursor.channelId,
  lastReadMessageId: accountChannelCursor.readMessageId,
  lastReadAt: sql<string>`COALESCE(${accountChannelCursor.readAt}, '')`.as("last_read_at"),
  lastReadSeq: accountChannelCursor.readSeq,
});

export const accountReadStateRowsBuilder = (db: Database, userId: string) =>
  db
    .select(accountReadStateColumns())
    .from(accountChannelCursor)
    .where(
      and(eq(accountChannelCursor.accountId, userId), isNotNull(accountChannelCursor.readMessageId)),
    );

export const accountReadStateDeltaRowsBuilder = (
  db: Database,
  userId: string,
  sinceRevision: number,
) =>
  db
    .select(accountReadStateColumns())
    .from(accountChannelCursor)
    .where(
      and(
        eq(accountChannelCursor.accountId, userId),
        gt(accountChannelCursor.updatedRev, sinceRevision),
        isNotNull(accountChannelCursor.readMessageId),
      ),
    );

export function resolveDeltaReadStateOrNull(
  revisionRows: ReadonlyArray<{ revision: number; fullSyncRevision: number }>,
  deltaRows: AccountReadState[],
  sinceRevision: number,
): AccountReadStateSnapshot | null {
  const revision = revisionRows[0]?.revision ?? 0;
  const fullSyncRevision = revisionRows[0]?.fullSyncRevision ?? 0;
  return sinceRevision <= revision && sinceRevision >= fullSyncRevision
    ? { revision, mode: "delta", readStates: deltaRows }
    : null;
}

export async function getAccountReadStateSnapshot(
  db: Database,
  userId: string,
  opts?: { sinceRevision?: number },
): Promise<AccountReadStateSnapshot> {
  const since = opts?.sinceRevision;
  if (since !== undefined && Number.isSafeInteger(since) && since >= 0) {
    const [revRows, deltaRows] = (await db.batch([
      accountReadStateRevisionMetaBuilder(db, userId),
      accountReadStateDeltaRowsBuilder(db, userId, since),
    ])) as unknown as [Array<{ revision: number; fullSyncRevision: number }>, AccountReadState[]];
    return resolveDeltaReadStateOrNull(revRows, deltaRows, since) ?? {
      ...(await getAccountReadStateSnapshot(db, userId)),
      mode: "full",
    };
  }
  const [revRows, readStates] = (await db.batch([
    accountReadStateRevisionBuilder(db, userId),
    accountReadStateRowsBuilder(db, userId),
  ])) as unknown as [Array<{ revision: number }>, AccountReadState[]];
  return { revision: revRows[0]?.revision ?? 0, readStates };
}

export async function getChannelReadStateSnapshot(
  db: Database,
  target: { userId: string; channelId: string },
) {
  const [revRows, readStates] = (await db.batch([
    accountReadStateRevisionBuilder(db, target.userId),
    channelReadStateBuilder(db, target.userId, target.channelId),
  ])) as unknown as [Array<{ revision: number }>, AccountReadState[]];
  return { revision: revRows[0]?.revision ?? 0, readState: readStates[0] ?? null };
}

function dedupeLatestByChannel<T extends { channelId: string; id: string; seq: number }>(
  messages: ReadonlyArray<T>,
): T[] {
  const maxByChannel = new Map<string, T>();
  for (const m of messages) {
    if (!m.channelId || !m.id || !Number.isInteger(m.seq) || m.seq < 1) continue;
    const prev = maxByChannel.get(m.channelId);
    if (!prev || m.seq > prev.seq) maxByChannel.set(m.channelId, m);
  }
  return [...maxByChannel.values()];
}

async function commitBulkReadTargets(
  db: Database,
  userId: string,
  targets: readonly CanonicalReadTarget[],
  clearMentions: boolean,
) {
  const pairs = targets.map((t) => ({ channelId: t.channelId, targetSeq: t.seq }));
  const readStmts = chunk([...targets], MASS_MARK_READ_CHUNK_SIZE).map((batch) =>
    clearMentions
      ? markManyKernelCursorsBuilder(db, userId, batch).returning({ channelId: accountChannelCursor.channelId })
      : markManyKernelCursorsBuilder(db, userId, batch),
  );
  const mentionStmts = clearMentions
    ? chunk(pairs, MASS_MARK_READ_CHUNK_SIZE).map((batch) =>
        markManyChannelMentionsReadBuilder(db, userId, batch).returning({ channelId: communityMention.channelId }),
      )
    : [];
  const effectCond = clearMentions
    ? or(
        readStateAdvancesAnyTargetCondition(db, userId, pairs),
        unreadAnyChannelMentionThroughSeqCondition(db, userId, pairs),
      )!
    : readStateAdvancesAnyTargetCondition(db, userId, pairs);
  const results = (await db.batch([
    advanceReadStateRevisionWhenBuilder(db, userId, effectCond),
    ...readStmts,
    ...mentionStmts,
    accountReadStateRevisionBuilder(db, userId),
  ] as any)) as unknown as unknown[][];
  const changedChannelSet = new Set<string>();
  if (clearMentions) {
    for (const rows of results.slice(1, 1 + readStmts.length + mentionStmts.length)) {
      for (const row of (rows as Array<{ channelId: string | null }> | undefined) ?? []) {
        if (row.channelId) changedChannelSet.add(row.channelId);
      }
    }
  }
  const revision = ((results.at(-1) as Array<{ revision: number }> | undefined)?.[0])?.revision ?? 0;
  return {
    changed: ((results[0] as Array<{ revision: number }> | undefined)?.length ?? 0) > 0,
    revision,
    changedChannelIds: [...changedChannelSet],
  };
}

export async function markAllServerChannelsRead(
  db: Database,
  userId: string,
  visibleChannelIds: string[],
): Promise<ReadAllResult> {
  const latest = visibleChannelIds.length > 0
    ? await getLatestMessagesByChannelIds(db, visibleChannelIds)
    : [];
  if (latest.length === 0) {
    const rev = (await accountReadStateRevisionBuilder(db, userId))[0]?.revision ?? 0;
    return { count: 0, changed: false, revision: rev };
  }
  const { changed, revision } = await commitBulkReadTargets(db, userId, latest, false);
  return { count: latest.length, changed, revision };
}

export async function markAllDmsRead(db: Database, userId: string): Promise<ReadAllResult> {
  const [dms, groupDmIds, workThreadIds] = await Promise.all([
    listDMs(db, userId),
    listGroupDmChannelIdsForUser(db, userId),
    listActiveWorkThreadChannelIdsForOwner(db, userId),
  ]);
  const groupDmThreadIds =
    groupDmIds.length > 0 ? await listParticipatingThreadIdsByParentIds(db, userId, groupDmIds) : [];
  return markAllServerChannelsRead(db, userId, [
    ...new Set([...dms.map((d) => d.id), ...groupDmIds, ...groupDmThreadIds, ...workThreadIds]),
  ]);
}

export async function listMessagesByChannelAndSeqPairs(
  db: Database,
  pairs: ReadonlyArray<{ channelId: string; seq: number }>,
) {
  const unique = new Map<string, [string, number]>();
  for (const p of pairs) {
    if (!p.channelId || !Number.isInteger(p.seq) || p.seq < 1) continue;
    const key = `${p.channelId}\0${p.seq}`;
    if (!unique.has(key)) unique.set(key, [p.channelId, p.seq]);
  }
  const list = [...unique.values()];
  if (list.length === 0) return [];
  const statements = chunk(list, MASS_MARK_READ_CHUNK_SIZE).map((batch) => {
    const encoded = JSON.stringify(batch);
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
          eq(communityMessage.channelId, sql<string>`CAST(json_extract(msg_pair.value, '$[0]') AS TEXT)`),
          eq(communityMessage.seq, sql<number>`CAST(json_extract(msg_pair.value, '$[1]') AS INTEGER)`),
        ),
      );
  });
  return (
    (await runBatchDynamic(db, statements)) as Array<
      Array<{ id: string; channelId: string; createdAt: string; seq: number }>
    >
  ).flat();
}

export async function syncOwnerAckReadStateBatch(
  db: Database,
  userId: string,
  messages: ReadonlyArray<CanonicalReadTarget>,
) {
  const deduped = dedupeLatestByChannel(messages);
  if (deduped.length === 0) return { changed: false, revision: 0, changedChannelIds: [] as string[] };
  return commitBulkReadTargets(db, userId, deduped, true);
}

export function buildBumpReadCursorsBatchStatements(
  db: Database,
  userId: string,
  messages: ReadonlyArray<CanonicalReadTarget>,
): BatchItem<"sqlite">[] {
  const deduped = dedupeLatestByChannel(messages);
  if (deduped.length === 0) return [];
  return chunk(deduped, MASS_MARK_READ_CHUNK_SIZE).flatMap((batch) => [
    markManyKernelCursorsBuilder(db, userId, batch),
    markManyChannelMentionsReadBuilder(
      db,
      userId,
      batch.map((m) => ({ channelId: m.channelId, targetSeq: m.seq })),
    ),
  ]);
}

export async function bumpReadCursorsBatch(
  db: Database,
  userId: string,
  messages: ReadonlyArray<CanonicalReadTarget>,
): Promise<void> {
  const statements = buildBumpReadCursorsBatchStatements(db, userId, messages);
  if (statements.length > 0) await runBatchDynamic(db, statements);
}

export const channelReadStateBuilder = (db: Database, userId: string, channelId: string) =>
  db
    .select(accountReadStateColumns())
    .from(accountChannelCursor)
    .where(
      and(
        eq(accountChannelCursor.accountId, userId),
        eq(accountChannelCursor.channelId, channelId),
        isNotNull(accountChannelCursor.readMessageId),
      ),
    )
    .limit(1);

export async function getReadState(db: Database, target: { userId: string; channelId: string }) {
  const [row] = await db
    .select({
      id: sql<string>`${accountChannelCursor.accountId} || ':' || ${accountChannelCursor.channelId}`.as("id"),
      userId: accountChannelCursor.accountId,
      channelId: accountChannelCursor.channelId,
      lastReadAt: sql<string>`COALESCE(${accountChannelCursor.readAt}, '')`.as("last_read_at"),
      lastReadMessageId: accountChannelCursor.readMessageId,
      lastReadSeq: accountChannelCursor.readSeq,
      revision: accountChannelCursor.updatedRev,
    })
    .from(accountChannelCursor)
    .where(
      and(
        eq(accountChannelCursor.accountId, target.userId),
        eq(accountChannelCursor.channelId, target.channelId),
        isNotNull(accountChannelCursor.readMessageId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function getEffectiveWatermarkSeq(
  db: Database,
  target: { userId: string; channelId: string },
): Promise<number> {
  const [row] = await db
    .select({
      watermarkSeq: sql<number>`MAX(COALESCE(${accountChannelCursor.readSeq}, 0), COALESCE(${accountChannelCursor.floorSeq}, 0))`.as("watermark_seq"),
    })
    .from(accountChannelCursor)
    .where(
      and(
        eq(accountChannelCursor.accountId, target.userId),
        eq(accountChannelCursor.channelId, target.channelId),
      ),
    )
    .limit(1);
  return row?.watermarkSeq ?? 0;
}
