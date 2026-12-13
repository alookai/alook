import { and, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import type { Database } from "../..";
import { communityMessage } from "../../community-schema";
import { workThreadMeta } from "../../work-threads-schema";
import { WORK_THREAD_MAX_RETAINED_TURN_META } from "../../../community/work-threads";

const MAX_EVICTIONS_PER_SETTLEMENT = 16;

interface RetainedMetaWindow {
  nextIds: string[];
  evictedIds: string[];
}

function parseRetainedMetaMessageIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "string" || entry.length === 0 || seen.has(entry)) continue;
    seen.add(entry);
    ids.push(entry);
  }
  return ids;
}

export function computeRetainedMetaWindow(
  existingJson: string | null | undefined,
  newMessageId: string,
  maxRetained = WORK_THREAD_MAX_RETAINED_TURN_META,
): RetainedMetaWindow {
  const limit = Number.isFinite(maxRetained)
    ? Math.max(0, Math.trunc(maxRetained))
    : WORK_THREAD_MAX_RETAINED_TURN_META;
  const existing = parseRetainedMetaMessageIds(existingJson);
  const filtered = newMessageId.length > 0 ? existing.filter((id) => id !== newMessageId) : existing;
  const combined = newMessageId.length > 0 ? [...filtered, newMessageId] : filtered;
  if (combined.length <= limit) {
    return { nextIds: combined, evictedIds: [] };
  }
  const evictCount = Math.min(combined.length - limit, MAX_EVICTIONS_PER_SETTLEMENT);
  return {
    evictedIds: combined.slice(0, evictCount),
    nextIds: combined.slice(evictCount),
  };
}

function buildUpdateRetainedMetaIdsSql(
  column: typeof workThreadMeta.metaMessageIdsJson,
  existingRaw: string,
  nextIds: readonly string[],
  newMessageId: string,
): SQL<string> {
  const nextJson = JSON.stringify(nextIds);
  return sql<string>`CASE WHEN ${column} = ${existingRaw} THEN ${nextJson} WHEN json_valid(${column}) = 1 AND json_type(${column}) = 'array' THEN json_insert(${column}, '$[#]', ${newMessageId}) ELSE ${nextJson} END`;
}

function buildPruneWorkTurnBlocksStatement(
  db: Database,
  channelId: string,
  messageId: string,
  now: string,
) {
  const isEmptyCompletedShell = sql`(trim(coalesce(${communityMessage.content}, ''), char(9, 10, 13, 32)) = '' AND json_extract(${communityMessage.embeds}, '$[0].status') = 'completed' AND json_array_length(${communityMessage.embeds}) = 1)`;
  return db
    .update(communityMessage)
    .set({
      embeds: sql`CASE WHEN ${isEmptyCompletedShell} THEN NULL ELSE json_set(json_remove(${communityMessage.embeds}, '$[0].usage'), '$[0].blocks', json('[]')) END`,
      deletedAt: sql`CASE WHEN ${isEmptyCompletedShell} THEN coalesce(${communityMessage.deletedAt}, ${now}) ELSE ${communityMessage.deletedAt} END`,
    })
    .where(
      and(
        eq(communityMessage.id, messageId),
        eq(communityMessage.channelId, channelId),
        isNotNull(communityMessage.embeds),
        sql`json_valid(${communityMessage.embeds}) = 1`,
        sql`json_type(${communityMessage.embeds}) = 'array'`,
        sql`json_extract(${communityMessage.embeds}, '$[0].kind') = 'work_turn'`,
        sql`(json_array_length(${communityMessage.embeds}, '$[0].blocks') > 0 OR json_type(${communityMessage.embeds}, '$[0].usage') IS NOT NULL OR (${isEmptyCompletedShell} AND ${communityMessage.deletedAt} IS NULL))`,
      ),
    );
}

export function planWorkTurnMetaRetention(
  db: Database,
  input: {
    channelId: string;
    existingMetaMessageIdsJson: string;
    assistantMessageId: string;
    hasPrunableMeta: boolean;
    now: string;
    maxRetained?: number;
  },
): {
  metaMessageIdsJsonSql?: SQL<string>;
  pruneStatements: ReturnType<typeof buildPruneWorkTurnBlocksStatement>[];
} {
  if (!input.hasPrunableMeta) {
    return { pruneStatements: [] };
  }
  const { nextIds, evictedIds } = computeRetainedMetaWindow(
    input.existingMetaMessageIdsJson,
    input.assistantMessageId,
    input.maxRetained,
  );
  return {
    metaMessageIdsJsonSql: buildUpdateRetainedMetaIdsSql(
      workThreadMeta.metaMessageIdsJson,
      input.existingMetaMessageIdsJson,
      nextIds,
      input.assistantMessageId,
    ),
    pruneStatements: evictedIds.map((evictedId) =>
      buildPruneWorkTurnBlocksStatement(db, input.channelId, evictedId, input.now),
    ),
  };
}
