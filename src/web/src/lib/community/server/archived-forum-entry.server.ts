import { communityChannelResourceFromStorage, FORUM_ARCHIVE_TAG, type CommunityChannelResource } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { requireMessageSurfaceAccess } from "./permissions.server"

type PostTarget = Pick<CommunityChannelResource, "type" | "serverId" | "parentChannelId" | "parentMessageId">

export async function readArchivedForumPost(db: Database, viewerId: string, channel: PostTarget) {
  const { serverId, parentChannelId, parentMessageId } = channel
  if (channel.type !== "thread" || !serverId || !parentChannelId || !parentMessageId) return
  const access = await requireMessageSurfaceAccess(db, parentChannelId, viewerId)
  if (!access.ok || access.value.surface !== "channel") return
  const parent = access.value.channel
  if (parent.type !== "forum" || parent.serverId !== serverId || parent.parentChannelId || parent.archived) return
  const [opener] = await withD1Retry(
    () => queries.communityMessage.getMessagesByIdsInScope(db, [parentMessageId], { channelId: parentChannelId }),
    { route: "community/archived-forum-opener" },
  )
  if (!opener || opener.deletedAt) return
  const tags = await withD1Retry(() => queries.communityMessageTag.listTagsForMessage(db, opener.id), { route: "community/archived-forum-tags" })
  if (!tags.includes(FORUM_ARCHIVE_TAG)) return
  return { parent: communityChannelResourceFromStorage(parent), opener, tags }
}
