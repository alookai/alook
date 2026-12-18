import { WS_EVENTS } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type { ApiEnv } from "../types"
import type { ApiExecutionContextLike } from "./broadcast"
import { broadcastDeliveriesSafe, broadcastToUserSafe, fanOutToUsers } from "./fanout"
import { cleanupOrEnqueueCommunityMedia } from "./media-cleanup"
import { scheduleWorkSessionClose } from "./work-thread"

export async function deleteWorkThreadAndFanout(
  deps: { db: Database; env: ApiEnv; executionCtx: ApiExecutionContextLike | undefined },
  input: {
    channelId: string
    ownerUserId: string
    machineId: string | null | undefined
    requireWorkThreadArchivedBefore?: string
    mediaCleanupWarningEvent: string
  },
): Promise<boolean> {
  const { db, env, executionCtx } = deps
  const { channelId, ownerUserId, machineId, requireWorkThreadArchivedBefore, mediaCleanupWarningEvent } = input
  const participatingUserIds =
    typeof queries.communityChannel?.listChannelMemberUserIds === "function"
      ? await queries.communityChannel.listChannelMemberUserIds(db, channelId).catch(() => [])
      : []
  const result = await queries.communityDeleteMedia.deleteChannelWithMedia(db, {
    channelId,
    serverId: null,
    ...(requireWorkThreadArchivedBefore ? { requireWorkThreadArchivedBefore } : {}),
  })
  if (!result.deleted) return false
  await cleanupOrEnqueueCommunityMedia(db, env.COMMUNITY_MEDIA, executionCtx, {
    keys: result.cleanupKeys,
    warning: { event: mediaCleanupWarningEvent, fields: { channelId } },
  })
  scheduleWorkSessionClose(env, executionCtx, machineId, channelId, { cleanupScratch: true })
  const deleteRecipients = [...new Set([ownerUserId, ...participatingUserIds])]
  const deleteEvent = {
    type: WS_EVENTS.CHANNEL_DELETE,
    serverId: null,
    channelId,
    parentChannelId: null,
  } as const
  await Promise.allSettled([
    ...(result.readStateRevisions?.length
      ? [
          broadcastDeliveriesSafe(
            deps,
            result.readStateRevisions.map((revision) => ({
              userId: revision.userId,
              event: {
                type: WS_EVENTS.READ_STATE_ADVANCED,
                revision: revision.revision,
                inboxChanged: true,
              },
            })),
          ),
        ]
      : []),
    deleteRecipients.length === 1
      ? broadcastToUserSafe(deps, deleteRecipients[0]!, deleteEvent)
      : fanOutToUsers(deps, deleteRecipients, deleteEvent),
    broadcastToUserSafe(deps, ownerUserId, {
      type: WS_EVENTS.WORK_THREAD_UPDATED,
      channelId,
      thread: null,
      deleted: true,
    }),
    broadcastToUserSafe(deps, ownerUserId, {
      type: WS_EVENTS.UNREAD_BUMP,
      userId: ownerUserId,
      channelId,
    }),
  ])
  return true
}
