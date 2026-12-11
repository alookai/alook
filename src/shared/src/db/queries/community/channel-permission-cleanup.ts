import { and, eq, inArray, or } from "drizzle-orm";
import type { Database } from "../../index";
import {
  communityBotChannelFollow,
  communityChannel,
  communityChannelMember,
  communityMessageMark,
} from "../../community-schema";
import { jsonTextSet } from "../json-set";
import { buildDeleteChannelPinsForUsersInChannelsStatement } from "./thread-pin";

export async function cleanupDroppedPermissionState(
  db: Database,
  channelId: string,
  userIds: readonly string[],
  opts: { clearFollows: boolean; clearMarks: boolean; clearChildNotify: boolean; clearThreadPins?: boolean },
) {
  if (userIds.length === 0) return [] as Array<{ botId: string; channelId: string; serverId: string | null }>;
  const childIds = db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(eq(communityChannel.parentChannelId, channelId));
  const userMatcher = (col: any) =>
    userIds.length === 1 ? eq(col, userIds[0]!) : inArray(col, jsonTextSet(db, [...userIds]));

  const statements: any[] = [];
  let followsIdx = -1;
  if (opts.clearFollows) {
    followsIdx = statements.length;
    statements.push(
      db
        .delete(communityBotChannelFollow)
        .where(
          and(
            userMatcher(communityBotChannelFollow.botId),
            or(
              eq(communityBotChannelFollow.channelId, channelId),
              inArray(communityBotChannelFollow.channelId, childIds),
            ),
          ),
        )
        .returning({
          botId: communityBotChannelFollow.botId,
          channelId: communityBotChannelFollow.channelId,
          serverId: communityBotChannelFollow.serverId,
        }),
    );
  }
  if (opts.clearMarks) {
    statements.push(
      db
        .delete(communityMessageMark)
        .where(
          and(
            userMatcher(communityMessageMark.userId),
            or(
              eq(communityMessageMark.channelId, channelId),
              inArray(communityMessageMark.channelId, childIds),
            ),
          ),
        ),
    );
  }
  if (opts.clearChildNotify) {
    statements.push(
      db
        .delete(communityChannelMember)
        .where(
          and(
            inArray(communityChannelMember.channelId, childIds),
            userMatcher(communityChannelMember.userId),
            eq(communityChannelMember.relation, "notify"),
          ),
        ),
    );
  }
  if (opts.clearThreadPins) {
    statements.push(
      buildDeleteChannelPinsForUsersInChannelsStatement(db, userIds, childIds),
    );
  }
  if (statements.length === 0) return [];
  const results = (await db.batch(statements as any)) as any[];
  return followsIdx >= 0
    ? ((results[followsIdx] as Array<{ botId: string; channelId: string; serverId: string | null }>) ?? [])
    : [];
}
