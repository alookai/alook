import {
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  CommunityCategoryResourceSchema,
  CommunityChannelMembershipResourceSchema,
  CommunityResourceBundleSchema,
  CommunityServerResourceSchema,
  communityChannelResourceFromStorage,
  communityMessageProfileIds,
  isServerOwner,
  queries,
  withD1Retry,
  type CommunityResourceBundle,
  type Database,
} from "@alook/shared"
import { serverIconUrl } from "./list-channels"
import {
  loadApiMessageContext,
  mapMessageForApi,
  readCommunityResourceProfiles,
} from "./message-payload"

type PrefetchedBundleChannel = NonNullable<
  Awaited<ReturnType<typeof queries.communityChannel.getChannel>>
>

export async function readCommunityResourceBundle(
  db: Database,
  viewerId: string,
  input: {
    channelIds: string[]
    profileIds?: string[]
    messageIds?: string[]
    serverIds?: string[]
    includeCategories?: boolean
    includeDmPeers?: boolean
    prefetchedChannels?: readonly PrefetchedBundleChannel[]
  },
): Promise<CommunityResourceBundle> {
  const channelIds = new Set(input.channelIds)
  const prefetchedChannelById = new Map(
    (input.prefetchedChannels ?? []).map((row) => [row.id, row] as const),
  )
  const readChannels = async (ids: string[]) => {
    const missing = ids.filter((id) => !prefetchedChannelById.has(id))
    const fetchedById = new Map<string, PrefetchedBundleChannel>()
    if (missing.length > 0) {
      const rows = await withD1Retry(
        () => queries.communityChannel.listReadableMessageChannelsForUser(db, viewerId, missing),
        { route: "community/permissions:channel-member" },
      )
      for (const row of rows) fetchedById.set(row.id, row)
      if (missing.some((id) => !fetchedById.has(id))) throw new Error("Attention access changed")
    }
    return ids.map((id) =>
      communityChannelResourceFromStorage(prefetchedChannelById.get(id) ?? fetchedById.get(id)!),
    )
  }
  const channels = await readChannels([...channelIds])
  const missingParents = [
    ...new Set(
      channels.flatMap((row) =>
        row.parentChannelId && !channelIds.has(row.parentChannelId) ? [row.parentChannelId] : [],
      ),
    ),
  ]
  if (missingParents.length) channels.push(...(await readChannels(missingParents)))
  const allowedIds = channels.map((row) => row.id)
  const categoryIds = input.includeCategories
    ? [...new Set(channels.flatMap((row) => (row.categoryId ? [row.categoryId] : [])))]
    : []
  const dmIds = input.includeDmPeers
    ? channels.filter((row) => row.type === "dm").map((row) => row.id)
    : []
  const requestedServerIds = [
    ...new Set([
      ...(input.serverIds ?? []),
      ...channels.flatMap((row) => (row.serverId ? [row.serverId] : [])),
    ]),
  ]
  const initialProfileIds = [...new Set([viewerId, ...(input.profileIds ?? [])])]
  const [messageRows, serverRows, membershipRows, categories, dmPeerRows, initialProfiles] =
    await Promise.all([
      queries.communityMessage.getMessagesByIdsInChannels(db, input.messageIds ?? [], allowedIds),
      requestedServerIds.length
        ? typeof queries.communityServer.listUserServerSummariesByIds === "function"
          ? queries.communityServer.listUserServerSummariesByIds(db, viewerId, requestedServerIds)
          : queries.communityServer.listUserServers(db, viewerId)
        : Promise.resolve([]),
      queries.communityChannel.listChannelMembershipsForUserInChannels(db, viewerId, allowedIds),
      categoryIds.length
        ? queries.communityCategory.getCategoriesByIds(db, categoryIds)
        : Promise.resolve([]),
      dmIds.length
        ? queries.communityDm.listOtherDmAccessMembers(db, viewerId, dmIds)
        : Promise.resolve([]),
      readCommunityResourceProfiles(db, initialProfileIds),
    ])
  if (input.messageIds?.some((id) => !messageRows.some((row) => row.id === id))) {
    throw new Error("Requested message resource missing from scope")
  }
  const resolvedMessages =
    messageRows.length > 0
      ? await loadApiMessageContext(
          db,
          viewerId,
          messageRows.map((row) => row.id),
          () =>
            queries.communityMessage.getMessagesByIdsInChannels(
              db,
              messageRows.flatMap((row) => (row.replyToId ? [row.replyToId] : [])),
              allowedIds,
            ),
          { skipEmpty: true, rootMessages: messageRows },
        ).then((context) => {
          const mapped = messageRows.map((row) =>
            mapMessageForApi(
              row,
              context(row.channelId),
              COMMUNITY_RESOURCE_CONTRACT_VERSION,
              row.channelId,
            ),
          )
          mapped.push(
            ...[
              ...new Map(
                messageRows
                  .flatMap((row) => context(row.channelId).relatedMessages ?? [])
                  .map((message) => [message.id, message]),
              ).values(),
            ],
          )
          return mapped
        })
      : []
  const requestedProfileSet = new Set(initialProfileIds)
  const extraProfileIds = [
    ...new Set([
      ...dmPeerRows.map((row) => row.userId),
      ...communityMessageProfileIds(resolvedMessages),
    ]),
  ].filter((id) => !requestedProfileSet.has(id))
  const extraProfiles =
    extraProfileIds.length > 0 ? await readCommunityResourceProfiles(db, extraProfileIds) : []
  const profiles =
    extraProfiles.length > 0
      ? [...new Map([...initialProfiles, ...extraProfiles].map((row) => [row.id, row])).values()]
      : initialProfiles
  const profileIds = new Set(profiles.map((row) => row.id))
  const dmPeers = new Map(
    dmPeerRows.filter((row) => profileIds.has(row.userId)).map((row) => [row.channelId, row]),
  )
  const serverIds = new Set([
    ...(input.serverIds ?? []),
    ...channels.flatMap((row) => (row.serverId ? [row.serverId] : [])),
  ])
  const selectedServers = serverRows.flatMap((row, position) =>
    serverIds.has(row.id) ? [{ row, position }] : [],
  )
  const relations = membershipRows.map((row) => CommunityChannelMembershipResourceSchema.parse(row))
  const accessByChannel = new Map(
    relations.filter((row) => row.relation === "access").map((row) => [row.channelId, row]),
  )
  return CommunityResourceBundleSchema.parse({
    viewerId,
    servers: selectedServers.map(({ row, position }) =>
      CommunityServerResourceSchema.parse({
        id: row.id,
        position,
        name: row.name,
        discriminator: row.discriminator,
        description: row.description,
        ownerId: row.ownerId,
        icon: serverIconUrl(row),
        official: row.official,
        isOwner: isServerOwner(row.role),
        ...("invitePolicy" in row && row.invitePolicy ? { invitePolicy: row.invitePolicy } : {}),
        ...("privateChannelCreatePolicy" in row && row.privateChannelCreatePolicy
          ? { privateChannelCreatePolicy: row.privateChannelCreatePolicy }
          : {}),
        ...("defaultNotificationLevel" in row && row.defaultNotificationLevel
          ? { defaultNotificationLevel: row.defaultNotificationLevel }
          : {}),
        ...("theme" in row && row.theme !== undefined ? { theme: row.theme } : {}),
      }),
    ),
    serverMemberships: selectedServers.map(({ row }) => ({
      serverId: row.id,
      userId: viewerId,
      memberId: row.memberId,
      role: row.role,
    })),
    channels,
    ...(input.includeCategories
      ? {
          categories: categories.map((row) =>
            CommunityCategoryResourceSchema.parse({
              id: row.id,
              serverId: row.serverId,
              name: row.name,
              position: row.position,
              private: row.private === 1,
              creatorId: row.creatorId,
            }),
          ),
        }
      : {}),
    ...(input.includeDmPeers ? { dmPeers: [...dmPeers.values()] } : {}),
    memberships: [
      ...channels.map(
        (row) =>
          accessByChannel.get(row.id) ?? {
            channelId: row.id,
            userId: viewerId,
            relation: "access",
            source: "access-decision",
          },
      ),
      ...relations.filter((row) => row.relation === "notify"),
    ],
    profiles,
    messages: resolvedMessages,
  })
}
