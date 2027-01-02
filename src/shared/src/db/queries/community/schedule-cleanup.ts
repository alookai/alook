import { and, eq, isNotNull, or, sql, type SQL } from "drizzle-orm";
import type { Database } from "../..";
import { communityChannelMember, communityServerMember } from "../../community-schema";
import { communityScheduleEvent } from "../../community-schedule-schema";
import { user } from "../../schema";
import { inJsonTextSetSql } from "../json-set";

export interface DisabledScheduleRef {
  eventId: string;
  ownerUserId: string;
}

export async function listCandidateBotIdsForServer(
  db: Database,
  serverId: string,
): Promise<string[]> {
  const rows = await db
    .select({ userId: communityServerMember.userId })
    .from(communityServerMember)
    .crossJoin(user)
    .where(and(
      eq(communityServerMember.serverId, serverId),
      eq(user.id, communityServerMember.userId),
      sql`+${user.isBot} = 1`,
    ));
  return [...new Set(rows.map((row) => row.userId))];
}

export async function listCandidateBotIdsForChannelAnchor(
  db: Database,
  anchorChannelId: string,
): Promise<string[]> {
  const rows = await db
    .select({ userId: communityChannelMember.userId })
    .from(communityChannelMember)
    .crossJoin(user)
    .where(and(
      eq(communityChannelMember.channelId, anchorChannelId),
      eq(communityChannelMember.relation, "access"),
      eq(user.id, communityChannelMember.userId),
      sql`+${user.isBot} = 1`,
    ));
  return [...new Set(rows.map((row) => row.userId))];
}

export function buildDisableSchedulesForChannelsStatement(
  db: Database,
  input: {
    botIds: readonly string[];
    channelIds: readonly string[];
    nowMs?: number;
    guard?: SQL;
  },
) {
  const uniqueBotIds = [...new Set(input.botIds.filter((id) => id.length > 0))];
  const uniqueChannelIds = [...new Set(input.channelIds.filter((id) => id.length > 0))];
  const nowMs = input.nowMs ?? Date.now();
  return db
    .update(communityScheduleEvent)
    .set({
      nextRunAtMs: null,
      version: sql`${communityScheduleEvent.version} + 1`,
      updatedAtMs: nowMs,
    })
    .where(and(
      inJsonTextSetSql(communityScheduleEvent.createdByUserId, uniqueBotIds),
      inJsonTextSetSql(communityScheduleEvent.sourceChannelId, uniqueChannelIds),
      isNotNull(communityScheduleEvent.nextRunAtMs),
      ...(input.guard ? [input.guard] : []),
    ))
    .returning({
      eventId: communityScheduleEvent.id,
      ownerUserId: communityScheduleEvent.ownerUserId,
    });
}

export function buildDisableSchedulesForMessageOrChannelStatement(
  db: Database,
  input: {
    botIds: readonly string[];
    messageId: string;
    channelId?: string | null;
    nowMs?: number;
    guard?: SQL;
  },
) {
  const uniqueBotIds = [...new Set(input.botIds.filter((id) => id.length > 0))];
  const nowMs = input.nowMs ?? Date.now();
  const sourcePredicate = input.channelId
    ? or(
        eq(communityScheduleEvent.sourceMessageId, input.messageId),
        eq(communityScheduleEvent.sourceChannelId, input.channelId),
      )!
    : eq(communityScheduleEvent.sourceMessageId, input.messageId);
  return db
    .update(communityScheduleEvent)
    .set({
      nextRunAtMs: null,
      version: sql`${communityScheduleEvent.version} + 1`,
      updatedAtMs: nowMs,
    })
    .where(and(
      inJsonTextSetSql(communityScheduleEvent.createdByUserId, uniqueBotIds),
      sourcePredicate,
      isNotNull(communityScheduleEvent.nextRunAtMs),
      ...(input.guard ? [input.guard] : []),
    ))
    .returning({
      eventId: communityScheduleEvent.id,
      ownerUserId: communityScheduleEvent.ownerUserId,
    });
}

export function buildDisableScheduleEventBySourceMessageStatement(
  db: Database,
  input: {
    eventId: string;
    ownerUserId: string;
    sourceMessageId: string;
    nowMs: number;
  },
) {
  return db
    .update(communityScheduleEvent)
    .set({
      nextRunAtMs: null,
      version: sql`${communityScheduleEvent.version} + 1`,
      updatedAtMs: input.nowMs,
    })
    .where(and(
      eq(communityScheduleEvent.id, input.eventId),
      eq(communityScheduleEvent.ownerUserId, input.ownerUserId),
      eq(communityScheduleEvent.sourceMessageId, input.sourceMessageId),
      isNotNull(communityScheduleEvent.nextRunAtMs),
    ))
    .returning({
      eventId: communityScheduleEvent.id,
      ownerUserId: communityScheduleEvent.ownerUserId,
    });
}
