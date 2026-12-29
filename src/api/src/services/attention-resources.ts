import {
  AccountAttentionSnapshotSchema, COMMUNITY_RESOURCE_CONTRACT_VERSION, CommunityCategoryResourceSchema,
  CommunityChannelMembershipResourceSchema, CommunityResourceBundleSchema, CommunityServerResourceSchema,
  DECISION_CARD_MESSAGE_TYPE, communityChannelResourceFromStorage, communityMessageProfileIds, isServerOwner,
  type AccountAttentionProjection, type AccountAttentionSnapshot, type ActorVisibilityScope,
  type CommunityReadStateSnapshot, type CommunityResourceBundle,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { serverIconUrl } from "./list-channels"
import {
  loadApiMessageContext,
  mapMessageForApi,
  readCommunityResourceProfiles,
  type ApiMessagePayloadRow,
  type ApiPrefetchedMessageContext,
} from "./message-payload"

export type ApiPrefetchedBundleChannel = NonNullable<
  Awaited<ReturnType<typeof queries.communityChannel.getChannel>>
>
export type ApiPrefetchedBundleMessage = ApiMessagePayloadRow & { channelId: string }

export async function hydrateAttentionResources(
  db: Database,
  viewerId: string,
  projection: AccountAttentionProjection,
  includeCategories = false,
  prefetchedChannels?: readonly ApiPrefetchedBundleChannel[],
  opts?: {
    prefetchedMessages?: readonly ApiPrefetchedBundleMessage[]
    preloadedViewerServerIds?: readonly string[]
    preloadedAccessMemberships?: ReadonlyArray<{
      channelId: string
      userId: string
      relation: "access"
      source: string
    }>
    readState?: CommunityReadStateSnapshot
  },
): Promise<AccountAttentionSnapshot> {
  const liveIncluded = {
    servers: projection.included.servers,
    channels: projection.included.channels,
    dms: projection.included.dms,
    ...(projection.included.groupDms ? { groupDms: projection.included.groupDms } : {}),
    profiles: projection.included.profiles,
    messages: projection.included.messages,
  }
  const resources = await readCommunityResourceBundle(db, viewerId, {
    channelIds: [
      ...liveIncluded.channels.map((row) => row.id),
      ...liveIncluded.dms.map((row) => row.id),
      ...(liveIncluded.groupDms ?? []).map((row) => row.id),
      ...liveIncluded.messages.map((row) => row.channelId),
    ],
    profileIds: liveIncluded.profiles.map((row) => row.userId),
    messageIds: liveIncluded.messages.map((row) => row.id),
    questionMessages: liveIncluded.messages
      .filter((row) => row.type === DECISION_CARD_MESSAGE_TYPE)
      .map((row) => ({ id: row.id, channelId: row.channelId })),
    serverIds: liveIncluded.servers.map((row) => row.id),
    includeCategories,
    ...(prefetchedChannels ? { prefetchedChannels } : {}),
    ...(opts?.prefetchedMessages ? { prefetchedMessages: opts.prefetchedMessages } : {}),
    ...(opts?.preloadedViewerServerIds
      ? { preloadedViewerServerIds: opts.preloadedViewerServerIds }
      : {}),
    ...(opts?.preloadedAccessMemberships
      ? {
          preloadedAccessMemberships: opts.preloadedAccessMemberships,
          skipNotifyMemberships: true,
        }
      : {}),
  })
  return AccountAttentionSnapshotSchema.parse({
    ...projection,
    included: liveIncluded,
    resources: {
      ...resources,
      memberships: resources.memberships.filter((row) => row.relation === "access"),
    },
    ...(opts?.readState ? { readState: opts.readState } : {}),
  })
}

export async function readCommunityResourceBundle(
  db: Database,
  viewerId: string,
  input: {
    channelIds: string[]
    profileIds?: string[]
    messageIds?: string[]
    questionMessages?: Array<{ id: string; channelId: string }>
    serverIds?: string[]
    includeCategories?: boolean
    includeDmPeers?: boolean
    prefetchedChannels?: readonly ApiPrefetchedBundleChannel[]
    prefetchedMessages?: readonly ApiPrefetchedBundleMessage[]
    preloadedViewerServerIds?: readonly string[]
    preloadedAccessMemberships?: ReadonlyArray<{
      channelId: string
      userId: string
      relation: "access"
      source: string
    }>
    skipNotifyMemberships?: boolean
    sidebarHydration?: {
      serverId: string
      threadIds: readonly string[]
      onUnreadThreadIds: (ids: Set<string>) => void
    }
    allowMissingMessages?: boolean
    alwaysHideNonFriendBots?: boolean
  },
): Promise<CommunityResourceBundle> {
  const channelIds = new Set(input.channelIds)
  const prefetchedChannelById = new Map(
    (input.prefetchedChannels ?? []).map((row) => [row.id, row] as const),
  )
  const readChannels = async (ids: string[]) => {
    const missing = ids.filter((id) => !prefetchedChannelById.has(id))
    const fetchedById = new Map<string, ApiPrefetchedBundleChannel>()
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
  const allowedIdSet = new Set(allowedIds)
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
  const requestedMessageIds = [...new Set(input.messageIds ?? [])]
  const prefetchedMessageById = new Map(
    (input.prefetchedMessages ?? [])
      .filter((row) => allowedIdSet.has(row.channelId))
      .map((row) => [row.id, row] as const),
  )
  const missingMessageIds = requestedMessageIds.filter((id) => !prefetchedMessageById.has(id))
  const allMessagesPrefetched = requestedMessageIds.length > 0 && missingMessageIds.length === 0
  const prefetchedRequestedMessages = allMessagesPrefetched
    ? requestedMessageIds.map((id) => prefetchedMessageById.get(id)!)
    : []
  const initialProfileIds = [
    ...new Set([
      viewerId,
      ...(input.profileIds ?? []),
      ...prefetchedRequestedMessages.map((row) => row.authorId),
    ]),
  ]

  const canSidebarBatch =
    Boolean(input.sidebarHydration)
    && typeof (db as unknown as { select?: unknown })?.select === "function"
    && typeof queries.communityBatchSidebarReads?.batchReadSidebarHydration === "function"
  const canBatch =
    typeof db.batch === "function"
    && typeof queries.communityBatchReads?.batchReadResourceBundle === "function"
  let messageRows: ApiPrefetchedBundleMessage[]
  let serverRows: Awaited<ReturnType<typeof queries.communityServer.listUserServerSummariesByIds>>
  let membershipRows: Awaited<
    ReturnType<typeof queries.communityChannel.listChannelMembershipsForUserInChannels>
  >
  let categories: Awaited<ReturnType<typeof queries.communityCategory.getCategoriesByIds>>
  let dmPeerRows: Awaited<ReturnType<typeof queries.communityDm.listOtherDmAccessMembers>>
  let initialProfiles: Awaited<ReturnType<typeof readCommunityResourceProfiles>>
  let prefetchedContext: ApiPrefetchedMessageContext | undefined
  let prefetchedRootMedia:
    | {
        attachments: ApiPrefetchedMessageContext["attachments"]
        reactionsByMessage: ApiPrefetchedMessageContext["reactionsByMessage"]
      }
    | undefined

  const allChannelsInSingleServer =
    requestedServerIds.length === 1
    && channels.every((ch) => ch.serverId === requestedServerIds[0])
  const allNonServerChannels =
    channels.length > 0 && channels.every((ch) => !ch.serverId)
  const effectiveAlwaysHideNonFriends =
    Boolean(input.alwaysHideNonFriendBots) || allNonServerChannels
  const profileServerId =
    !effectiveAlwaysHideNonFriends && allChannelsInSingleServer && dmIds.length === 0
      ? requestedServerIds[0]
      : null
  const profileScope: ActorVisibilityScope = profileServerId
    ? { kind: "server", serverId: profileServerId, viewerId }
    : effectiveAlwaysHideNonFriends
      ? { kind: "group_dm", viewerId }
      : { kind: "viewer", viewerId, preloadedViewerServerIds: input.preloadedViewerServerIds }

  if (canSidebarBatch && input.sidebarHydration) {
    const batched = await withD1Retry(
      () =>
        queries.communityBatchSidebarReads.batchReadSidebarHydration(db, {
          viewerId,
          serverId: input.sidebarHydration!.serverId,
          allowedChannelIds: allowedIds,
          parentMessageIds: missingMessageIds,
          threadIds: input.sidebarHydration!.threadIds,
        }),
      { route: "community/servers/channels:sidebar-hydration" },
    )
    input.sidebarHydration.onUnreadThreadIds(batched.unreadThreadIds)
    const fetchedMsgById = new Map(batched.messageRows.map((row) => [row.id, row] as const))
    messageRows = allMessagesPrefetched
      ? prefetchedRequestedMessages
      : requestedMessageIds.flatMap((id) => {
          const row = prefetchedMessageById.get(id) ?? fetchedMsgById.get(id)
          return row ? [row] : []
        })
    serverRows = batched.serverRows
    membershipRows = batched.membershipRows
    categories = []
    dmPeerRows = []
    initialProfiles = batched.initialProfiles
    prefetchedRootMedia = {
      attachments: batched.contextAttachments,
      reactionsByMessage: batched.contextReactionsByMessage,
    }
  } else if (canBatch) {
    const usePreloadedMemberships =
      Boolean(input.preloadedAccessMemberships) && input.skipNotifyMemberships === true
    const batchRootMedia =
      requestedMessageIds.length > 0 && (allMessagesPrefetched || !input.allowMissingMessages)
    const batched = await queries.communityBatchReads.batchReadResourceBundle(db, {
      viewerId,
      allowedChannelIds: allowedIds,
      messageIdsToFetch: missingMessageIds,
      serverIds: requestedServerIds,
      categoryIds,
      dmIds,
      initialProfileIds,
      profileServerId,
      alwaysHideNonFriendBots: effectiveAlwaysHideNonFriends,
      profileScope,
      ...(usePreloadedMemberships ? { skipMemberships: true } : {}),
      ...(batchRootMedia ? { contextMessageIds: requestedMessageIds } : {}),
      ...(batchRootMedia && input.questionMessages?.length
        ? { contextQuestionMessages: input.questionMessages }
        : {}),
      ...(allMessagesPrefetched
        ? {
            contextReplyToIds: prefetchedRequestedMessages.flatMap((row) =>
              row.replyToId ? [row.replyToId] : [],
            ),
          }
        : {}),
    })
    const fetchedMsgById = new Map(batched.messageRows.map((row) => [row.id, row] as const))
    messageRows = allMessagesPrefetched
      ? prefetchedRequestedMessages
      : requestedMessageIds.flatMap((id) => {
          const row = prefetchedMessageById.get(id) ?? fetchedMsgById.get(id)
          return row ? [row] : []
        })
    serverRows = batched.serverRows
    membershipRows = usePreloadedMemberships
      ? input.preloadedAccessMemberships!.filter((row) => allowedIdSet.has(row.channelId))
      : batched.membershipRows
    categories = batched.categories
    dmPeerRows = batched.dmPeerRows
    initialProfiles = batched.initialProfiles
    if (allMessagesPrefetched || batched.contextIncludesReplyMedia) {
      prefetchedContext = {
        attachments: batched.contextAttachments,
        reactionsByMessage: batched.contextReactionsByMessage,
        replyRows: batched.contextReplyRows,
        includesReplyMedia: batched.contextIncludesReplyMedia === true,
        ...(batched.contextRespondedUserIdsByMessageId
          ? { respondedUserIdsByMessageId: batched.contextRespondedUserIdsByMessageId }
          : {}),
        ...(batched.contextDismissedQuestionMessageIds
          ? { dismissedQuestionMessageIds: batched.contextDismissedQuestionMessageIds }
          : {}),
      }
    } else if (batchRootMedia) {
      prefetchedRootMedia = {
        attachments: batched.contextAttachments,
        reactionsByMessage: batched.contextReactionsByMessage,
      }
    }
  } else {
    const [
      fetchedMessages,
      fetchedServers,
      fetchedMemberships,
      fetchedCategories,
      fetchedDmPeers,
      fetchedProfiles,
    ] = await Promise.all([
      missingMessageIds.length > 0
        ? queries.communityMessage.getMessagesByIdsInChannels(db, missingMessageIds, allowedIds)
        : Promise.resolve([]),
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
      readCommunityResourceProfiles(db, initialProfileIds, profileScope),
    ])
    const fetchedMsgById = new Map(fetchedMessages.map((row) => [row.id, row] as const))
    messageRows = allMessagesPrefetched
      ? prefetchedRequestedMessages
      : requestedMessageIds.flatMap((id) => {
          const row = prefetchedMessageById.get(id) ?? fetchedMsgById.get(id)
          return row ? [row] : []
        })
    serverRows = fetchedServers
    membershipRows = fetchedMemberships
    categories = fetchedCategories
    dmPeerRows = fetchedDmPeers
    initialProfiles = fetchedProfiles
  }

  const messageRowIds = new Set(messageRows.map((row) => row.id))
  if (!input.allowMissingMessages && input.messageIds?.some((id) => !messageRowIds.has(id))) {
    throw new Error("Requested message resource missing from scope")
  }
  const messageReplyIds = messageRows.flatMap((row) => (row.replyToId ? [row.replyToId] : []))
  if (!prefetchedContext && prefetchedRootMedia) {
    const replyRows =
      messageReplyIds.length > 0
        ? await withD1Retry(
            () => queries.communityMessage.getMessagesByIdsInChannels(db, messageReplyIds, allowedIds),
            { route: "community/servers/channels:sidebar-opener-replies" },
          )
        : []
    prefetchedContext = {
      attachments: prefetchedRootMedia.attachments,
      reactionsByMessage: prefetchedRootMedia.reactionsByMessage,
      replyRows,
    }
  }
  const resolvedMessages =
    messageRows.length > 0
      ? await loadApiMessageContext(
          db,
          viewerId,
          messageRows.map((row) => row.id),
          () =>
            messageReplyIds.length > 0
              ? queries.communityMessage.getMessagesByIdsInChannels(db, messageReplyIds, allowedIds)
              : Promise.resolve([]),
          {
            skipEmpty: true,
            rootMessages: messageRows,
            ...(prefetchedContext
              ? { prefetchedContext }
              : { replyTarget: { replyIds: messageReplyIds, channelIds: allowedIds } }),
          },
        ).then((context) => {
          const mapped = messageRows.map((row) =>
            mapMessageForApi(
              row,
              context(row.channelId),
              COMMUNITY_RESOURCE_CONTRACT_VERSION,
              row.channelId,
            ),
          )
          const seenChannelIds = new Set<string>()
          const relatedById = new Map<string, (typeof mapped)[number]>()
          for (const row of messageRows) {
            if (seenChannelIds.has(row.channelId)) continue
            seenChannelIds.add(row.channelId)
            for (const related of context(row.channelId).relatedMessages ?? []) {
              relatedById.set(related.id, related)
            }
          }
          mapped.push(...relatedById.values())
          return mapped
        })
      : []
  const requestedProfileSet = new Set([
    ...initialProfileIds,
    ...initialProfiles.map((row) => row.id),
  ])
  const extraProfileIds = [
    ...new Set([
      ...dmPeerRows.map((row) => row.userId),
      ...communityMessageProfileIds(resolvedMessages),
    ]),
  ].filter((id) => !requestedProfileSet.has(id))
  const extraProfiles =
    extraProfileIds.length > 0
      ? await readCommunityResourceProfiles(db, extraProfileIds, profileScope)
      : []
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
        official: row.badge !== undefined ? row.badge === "official" : row.official,
        ...("badge" in row && row.badge !== undefined ? { badge: row.badge } : {}),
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
