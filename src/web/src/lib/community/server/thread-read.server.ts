import { CommunityResourceProfileSchema, communityReadSchemas, communityChannelResourceFromStorage, COMMUNITY_CONTRACT_VERSION, type CommunityContract } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { writeCommunityContractJSON } from "./read-contract.server"
import { loadApiMessageContext, mapMessageForApi } from "./message-payload.server"
import { canonicalUserImage } from "../storage"
import { resourceProfile, threadParticipantResources } from "../social/participant-resources"
import { readCommunityResourceProfiles } from "./resource-profiles.server"

type Included = { messages: Array<Parameters<typeof mapMessageForApi>[0] & { channelId: string; replyToId: string | null }>;
  tags: Array<{ messageId: string; tag: string }>;
  participants: Awaited<ReturnType<typeof queries.communityThread.listParticipantsForChannels>> }

export async function writeCommunityThreadsRead(db: Database, userId: string, channel: unknown, threads: unknown[], included?: Included,
  page = { nextCursor: null as string | null, hasMore: false }, contract: CommunityContract = COMMUNITY_CONTRACT_VERSION) {
  return writeCommunityContractJSON(await readCommunityThreadsResource(db, userId, channel, threads, included, page, contract), contract)
}

export async function readCommunityThreadsResource(db: Database, userId: string, channel: unknown, threads: unknown[], included?: Included,
  page = { nextCursor: null as string | null, hasMore: false }, contract: CommunityContract = COMMUNITY_CONTRACT_VERSION) {
  const normalizeChannel = communityChannelResourceFromStorage
  const parent = normalizeChannel(channel)
  const children = threads.map(normalizeChannel)
  if (children.some((child) => child.parentChannelId !== parent.id || child.serverId !== parent.serverId)) throw new Error("Thread resource scope mismatch")
  const items = included?.messages ?? []
  if (items.some((item) => item.channelId !== parent.id && !children.some((child) => child.id === item.channelId))) throw new Error("Included message scope mismatch")
  const ids = items.map((item) => item.id)
  const scopeIds = [parent.id, ...children.map((child) => child.id)]
  const contextForChannel = await loadApiMessageContext(db, userId, ids, () =>
    queries.communityMessage.getMessagesByIdsInChannels(db, items.flatMap((item) => item.replyToId ? [item.replyToId] : []), scopeIds),
  )
  const messages = items.map((item) => {
    const message = mapMessageForApi(item, contextForChannel(item.channelId), contract, item.channelId)
    return message
  })
  const related = [...new Map(items.flatMap(item => contextForChannel(item.channelId).relatedMessages ?? []).map(message => [message.id, message])).values()]
  messages.push(...related)
  const participants = threadParticipantResources((included?.participants ?? []).map((row) => ({
    channelId: row.channelId, userId: row.userId, isCreator: children.find((child) => child.id === row.channelId)?.creatorId === row.userId,
    participantCount: "participantCount" in row ? Number(row.participantCount) : undefined,
    profile: resourceProfile({ id: row.userId, name: CommunityResourceProfileSchema.shape.name.parse(row.userName), discriminator: row.discriminator, avatar: canonicalUserImage(row.userId, row.userImage, row.userAvatarVersion), avatarVersion: row.userAvatarVersion }),
  })))
  const profileIds = new Set(participants.profiles.map(profile => profile.id))
  const authorIds = [...new Set(items.flatMap(item => [item.authorId, ...(item.replyToId ? [contextForChannel(item.channelId).replyMap.get(item.replyToId)?.authorId] : [])]).filter((id): id is string => !!id && !profileIds.has(id)))]
  const authorProfiles = await readCommunityResourceProfiles(db, authorIds)
  return communityReadSchemas(contract).threads.parse({ contractVersion: contract, channelId: parent.id, channel: parent, threads: children,
    included: { messages, ...participants, profiles: [...participants.profiles, ...authorProfiles], tags: included?.tags ?? [] }, page })
}
