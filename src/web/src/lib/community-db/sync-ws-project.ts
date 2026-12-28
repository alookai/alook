import type { CommunityProfilePatch } from "@/lib/community/models/people"
import {
  BUSINESS_SCHEMA_VERSION,
  CommunityChannelResourceSchema,
  FORUM_ARCHIVE_TAG,
  isBotActivityActive,
  type CommunityContract,
  type CommunityUserCardRead,
  type CommunityWsEvent,
} from "@alook/shared"
import { notifyManager, type QueryClient } from "@tanstack/react-query"
import { applyMessageReaction, type Msg } from "@/lib/community/models/message"
import {
  communityUserProfilePatch,
  patchProfilePreservingGlobalBot,
  writeCommunityProfilePatches,
} from "@/lib/community/social/profile-seed"
import { canonicalUserImage } from "@/lib/community/storage"
import { projectCommunityMessageCreate } from "@/lib/community/messages/message-wire"
import { clearTypingIndicator, clearTypingIndicatorForUser } from "@/lib/community/messages/typing"
import { communityKeys } from "@/lib/query-keys"
import { normalizeSidechatTopic } from "@/lib/community/channels/dm-cache"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "./collections"
import { channelMembershipKey, canonicalChannelMembershipRow, canonicalChannelRow, serverMembershipKey, type MessageRow } from "./schema"
import { pruneBotMarksQueries, retireBotDirectoryScopes } from "@/lib/community/bots/bot-directory-lifecycle"
import { readCommunityCollectionRow } from "./write"
import { collectionRows, deleteRows, patchRows, recordEventWrites, upsertRows, withCanonicalWriteContext, writeCanonicalProfilePatches } from "./sync-internal"
import { collectChannelScopeIds, purgeCommunityChannel, purgeCommunityForumPost } from "./sync-retire"
import { ingestMessages, validateCommunityMessagePublication } from "./sync-messages"
import { removeSettledCommunityFriendCommands } from "./sync-structure"

function resolveChannelServerId(registry: CommunityDbRegistry, channelId: string): string | null | undefined {
  return registry.collections.channels.get(channelId)?.serverId
    ?? registry.runtime.ws.get().channelAccessScopes.get(channelId)?.serverId
}

function maskCachedMemberQueriesForBot(
  registry: CommunityDbRegistry,
  queryClient: QueryClient,
  userId: string,
  maskToHuman: boolean,
  serverId?: string,
): boolean {
  type MemberEntry = {
    userId: string
    isBot?: boolean
    statusEmoji?: string | null
    statusText?: string | null
    addRestrictedReason?: string
  }
  const maskList = (list?: MemberEntry[]) =>
    list?.map((m) => {
      if (m.userId !== userId) return m
      const { addRestrictedReason: _stripped, ...rest } = m
      return { ...rest, isBot: false, statusEmoji: undefined, statusText: undefined }
    })
  const matchesTarget = (list?: MemberEntry[]) =>
    list?.some((m) => m.userId === userId && (maskToHuman || m.isBot !== true)) ?? false
  let touched = false
  for (const query of queryClient.getQueryCache().findAll({ queryKey: ["community"] })) {
    const [, scope, scopeId, leaf] = query.queryKey
    if (scope === "servers" && leaf === "members") {
      if (serverId !== undefined && scopeId !== serverId) continue
      const data = query.state.data as { pages?: Array<{ members?: MemberEntry[] }> } | undefined
      if (!data?.pages?.some((p) => matchesTarget(p.members))) continue
      if (maskToHuman) {
        queryClient.setQueryData(query.queryKey, {
          ...data,
          pages: data.pages.map((p) => ({ ...p, members: maskList(p.members) })),
        })
      }
    } else if (scope === "channel" && (leaf === "members" || leaf === "addable-members")) {
      const data = query.state.data as { serverId?: string | null; members?: MemberEntry[] } | undefined
      if (
        serverId !== undefined
        && (data?.serverId ?? resolveChannelServerId(registry, String(scopeId))) !== serverId
      ) {
        continue
      }
      if (!data?.members || !matchesTarget(data.members)) continue
      if (maskToHuman) queryClient.setQueryData(query.queryKey, { ...data, members: maskList(data.members) })
    } else {
      continue
    }
    touched = true
    void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: maskToHuman })
  }
  if (maskToHuman) {
    const serverScopes = collectionRows(registry, "serverMemberships")
      .filter((row) => row.userId === userId && (serverId === undefined || row.serverId === serverId))
      .map((row) => ({ kind: "server-member" as const, serverId: row.serverId, memberId: row.memberId }))
    const channelScopes = serverId === undefined
      ? collectionRows(registry, "channelMemberships")
          .filter((row) => row.userId === userId)
          .map((row) => ({
            kind: "channel-member" as const,
            channelId: row.channelId,
            userId: row.userId,
            relation: row.relation,
          }))
      : []
    const retiredScopes = [...serverScopes, ...channelScopes]
    if (retiredScopes.length > 0) {
      void registry.retireAuxiliaryDisk(retiredScopes).catch(
        (error: unknown) => console.error("Directory cache retirement failed", error),
      )
    }
  }
  return touched
}

function evictAndScrubHiddenBotProfileCards(
  queryClient: QueryClient,
  userId: string,
  serverId?: string,
): void {
  const queryKey = serverId !== undefined
    ? communityKeys.profile(userId, serverId)
    : (["community", "profile", userId] as const)
  const exact = serverId !== undefined
  queryClient.removeQueries({ queryKey, exact, type: "inactive" })
  for (const query of queryClient.getQueryCache().findAll({ queryKey, exact })) {
    const activeCard = query.state.data as CommunityUserCardRead | undefined
    if (activeCard?.kind === "bot" && !activeCard.ownedByViewer) {
      queryClient.setQueryData<CommunityUserCardRead>(query.queryKey, {
        id: activeCard.id,
        name: activeCard.name,
        discriminator: activeCard.discriminator,
        image: activeCard.image,
        avatarVersion: activeCard.avatarVersion,
        aboutMe: "",
        bannerColor: activeCard.bannerColor,
        statusEmoji: null,
        statusText: null,
        mutualServers: activeCard.mutualServers,
        kind: "human",
      })
    }
  }
  void queryClient.invalidateQueries(
    { queryKey, exact, refetchType: "active" },
    { cancelRefetch: true },
  )
}

function hasCachedBotStateForUser(
  registry: CommunityDbRegistry,
  queryClient: QueryClient,
  userId: string,
): boolean {
  for (const users of registry.runtime.ui.get().typingByScope.values()) {
    if (users.has(userId)) return true
  }
  type MemberEntry = { userId: string; isBot?: boolean; addRestrictedReason?: string }
  const hasBotMember = (list?: MemberEntry[]) =>
    list?.some((m) => m.userId === userId && (m.isBot === true || Boolean(m.addRestrictedReason))) ?? false
  for (const query of queryClient.getQueryCache().findAll({ queryKey: ["community"] })) {
    const [, scope, scopeId, leaf] = query.queryKey
    if (scope === "profile" && scopeId === userId) {
      if ((query.state.data as CommunityUserCardRead | undefined)?.kind === "bot") return true
    } else if (scope === "servers" && leaf === "members") {
      const data = query.state.data as { pages?: Array<{ members?: MemberEntry[] }> } | undefined
      if (data?.pages?.some((p) => hasBotMember(p.members))) return true
    } else if (scope === "channel" && (leaf === "members" || leaf === "addable-members")) {
      const data = query.state.data as { members?: MemberEntry[] } | undefined
      if (hasBotMember(data?.members)) return true
    }
  }
  return false
}

function invalidateHiddenBotServerSurfaces(
  registry: CommunityDbRegistry,
  queryClient: QueryClient,
  userId: string,
  serverId?: string,
) {
  if (serverId === undefined) {
    clearTypingIndicatorForUser(queryClient, userId)
  } else {
    const scopesToClear: string[] = []
    for (const [scopeKey, users] of registry.runtime.ui.get().typingByScope) {
      if (!users.has(userId) || !scopeKey.startsWith("ch:")) continue
      if (resolveChannelServerId(registry, scopeKey.slice(3)) === serverId) {
        scopesToClear.push(scopeKey)
      }
    }
    for (const scopeKey of scopesToClear) clearTypingIndicator(queryClient, scopeKey, userId)
  }
  for (const query of queryClient.getQueryCache().findAll({ queryKey: ["community"] })) {
    const [, scope, scopeId, leaf] = query.queryKey
    const isServerBans = scope === "servers" && leaf === "bans"
      && (serverId === undefined || scopeId === serverId)
    const isChannelSurface = scope === "channel" && (leaf === "permissions" || leaf === "posters")
      && (serverId === undefined || resolveChannelServerId(registry, String(scopeId)) === serverId)
    if (!isServerBans && !isChannelSurface) continue
    void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true, refetchType: "active" })
  }
}

function projectProfilePatch(
  registry: CommunityDbRegistry,
  userId: string,
  patch: Omit<CommunityProfilePatch, "id">,
) {
  void writeCommunityProfilePatches([{ id: userId, ...patch }], registry, { event: true })
}

export function applySoftDeletedMessageToDb(
  registry: CommunityDbRegistry,
  input: {
    channelId: string
    messageId: string
    deletedAt: string
    lastMessageAt?: string | null
  },
): boolean {
  const existing = registry.collections.messages.get(input.messageId)
  const alreadyDeleted = Boolean(existing?.deletedAt)
  const hadAttention = collectionRows(registry, "attentionItems").some(
    (row) => row.messageId === input.messageId,
  )
  const hasChannelUnread = collectionRows(registry, "attentionScopes").some(
    (row) => row.channelId === input.channelId && (row.ordinaryUnread || Boolean(row.passiveUnread) || (row.unreadCount ?? 0) > 0 || row.attentionCount > 0),
  )

  void registry.retireAuxiliaryDisk([{ kind: "message", id: input.messageId }]).catch(
    (error) => console.error("Message cache retirement failed", error),
  )
  for (const key of [
    communityKeys.message(input.messageId),
    communityKeys.messageMarked(input.messageId),
    communityKeys.reactionDetails(input.messageId),
  ]) {
    void registry.queryClient.cancelQueries({ queryKey: key, exact: true })
    registry.queryClient.removeQueries({ queryKey: key, exact: true })
  }
  registry.queryClient.setQueryData<{ marked?: Array<{ m?: { id?: string } }> }>(
    communityKeys.inboxMarked(),
    (prev) => {
      if (!prev?.marked?.some((row) => row.m?.id === input.messageId)) return prev
      return { ...prev, marked: prev.marked.filter((row) => row.m?.id !== input.messageId) }
    },
  )
  pruneBotMarksQueries(registry.queryClient, (mark) => mark.m?.id === input.messageId)

  const pendingReply = registry.runtime.ui.get().pendingReply
  if (pendingReply && pendingReply.target.id === input.messageId) {
    registry.runtime.ui.actions.setPendingReply(null)
  }

  const dependentReplyIds = collectionRows(registry, "messages")
    .filter((row) => row.channelId === input.channelId && (row.replyToId === input.messageId || row.replyTo?.id === input.messageId))
    .map((row) => row.id)

  notifyManager.batch(() => {
    patchRows(
      registry,
      "messages",
      (row) => {
        if (row.channelId !== input.channelId) return row
        const sanitized: MessageRow = {
          id: row.id,
          channelId: row.channelId,
          seq: row.seq,
          authorId: row.authorId,
          createdAt: row.createdAt,
          deletedAt: input.deletedAt,
          type: row.type,
          content: "",
          replyToId: row.replyToId,
          clientNonce: row.clientNonce,
          attachments: [],
          ...(row.authorName !== undefined ? { authorName: row.authorName } : {}),
          ...(row.authorAvatar !== undefined ? { authorAvatar: row.authorAvatar } : {}),
          ...(row.authorAvatarVersion !== undefined ? { authorAvatarVersion: row.authorAvatarVersion } : {}),
          mentionType: null,
        }
        return sanitized
      },
      (row) => row.id === input.messageId && row.channelId === input.channelId,
      [input.messageId],
      ["deletedAt", "content", "attachments", "embeds", "reactions", "mentionType", "thread"],
    )

    if (dependentReplyIds.length > 0) {
      const dependentSet = new Set(dependentReplyIds)
      patchRows(
        registry,
        "messages",
        (row) => ({
          ...row,
          replyTo: { id: input.messageId, authorName: "Deleted user", deleted: true },
        }),
        (row) => dependentSet.has(row.id),
        dependentReplyIds,
        ["replyTo"],
      )
    }

    if (input.lastMessageAt !== undefined || !alreadyDeleted) {
      const fields: string[] = []
      if (input.lastMessageAt !== undefined) fields.push("lastMessageAt")
      if (!alreadyDeleted) fields.push("messageCount")
      patchRows(
        registry,
        "channels",
        (row) => ({
          ...row,
          ...(input.lastMessageAt !== undefined ? { lastMessageAt: input.lastMessageAt } : {}),
          ...(!alreadyDeleted
            ? { messageCount: Math.max(0, (row.messageCount ?? 0) - 1) }
            : {}),
        }),
        (row) => row.id === input.channelId,
        [input.channelId],
        fields,
      )
    }

    deleteRows(registry, "attentionItems", (row) => row.messageId === input.messageId)
  })

  return hadAttention || hasChannelUnread
}

export function projectCommunityWsEventToDb(
  queryClient: QueryClient,
  event: CommunityWsEvent,
  contract: CommunityContract = BUSINESS_SCHEMA_VERSION,
) {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return
  registry.assertOnlineAccount()
  return withCanonicalWriteContext(queryClient, { kind: "event" }, () => {
    switch (event.type) {
    case "community:friend.request": {
      const row = event.friendship
      const otherId = row.requesterId === registry.accountId ? row.addresseeId : row.requesterId
      if (collectionRows(registry, "friendships").some((friendship) => friendship.kind === "blocked" && friendship.userId === otherId)) break
      const outgoing = row.requesterId === registry.accountId
      upsertRows(registry, "friendships", [{ id: row.id, userId: outgoing ? row.addresseeId : row.requesterId, kind: outgoing ? "outgoing" : "incoming" }])
      return
    }
    case "community:friend.accept":
      patchRows(registry, "friendships", (row) => ({ ...row, kind: "accepted" as const, needsOwnerApproval: null }), (row) => row.id === event.friendshipId, [event.friendshipId], ["kind", "needsOwnerApproval"])
      deleteRows(registry, "attentionItems", (row) => row.kind === "friend_request" && row.sourceId === event.friendshipId)
      removeSettledCommunityFriendCommands(queryClient, [event.friendshipId])
      return
    case "community:friend.reject":
    case "community:friend.remove":
      deleteRows(registry, "friendships", (row) => row.id === event.friendshipId, [event.friendshipId])
      deleteRows(registry, "attentionItems", (row) => row.kind === "friend_request" && row.sourceId === event.friendshipId)
      removeSettledCommunityFriendCommands(queryClient, [event.friendshipId])
      return
    case "community:friend.block": {
      const retired = collectionRows(registry, "friendships").filter((row) => row.userId === event.userId).map((row) => row.id)
      recordEventWrites(registry, "friendships", [`user:${event.userId}`])
      deleteRows(registry, "friendships", (row) => row.userId === event.userId && (event.blockedByViewer === true || row.kind !== "blocked"))
      if (event.blockedByViewer) upsertRows(registry, "friendships", [{ id: `blocked:${event.userId}`, userId: event.userId, kind: "blocked" }])
      deleteRows(registry, "attentionItems", (row) => row.kind === "friend_request" && row.actorUserId === event.userId)
      removeSettledCommunityFriendCommands(queryClient, retired)
      return
    }
    case "community:friend.unblock": {
      recordEventWrites(registry, "friendships", [`user:${event.userId}`])
      if (event.unblockedByViewer === true) {
        deleteRows(
          registry,
          "friendships",
          (row) => row.userId === event.userId && row.kind === "blocked",
        )
      }
      return
    }
    case "community:message.create": {
      const projected = projectCommunityMessageCreate(event.message, event.channelId, contract)
      const graph = validateCommunityMessagePublication(registry, [projected, ...(event.relatedMessages ?? [])], event.profiles)
      notifyManager.batch(() => {
        void writeCanonicalProfilePatches(registry, graph.profiles.map(profile => communityUserProfilePatch(profile.id, profile)), true)
        ingestMessages(registry, event.channelId, graph.messages, graph.profiles, { alreadyValidated: true })
        if (event.message.createdAt && event.message.type !== "system") {
          patchRows(
            registry,
            "channels",
            (row) => ({ ...row, lastMessageAt: event.message.createdAt }),
            (row) => row.id === event.channelId && row.lastMessageAt !== event.message.createdAt,
            [event.channelId],
            ["lastMessageAt"],
          )
        }
      })
      return projected
    }
    case "community:message.updated": {
      const changes = {
        ...(event.approval !== undefined ? { approval: event.approval } : {}),
        ...(event.botCreation !== undefined ? { botCreation: event.botCreation } : {}),
        ...(event.serverSetup !== undefined ? { serverSetup: event.serverSetup } : {}),
        ...(event.botTrigger !== undefined ? { botTrigger: event.botTrigger } : {}),
      }
      const nextEmailApproval = event.emailSendApproval
      const fields = [
        ...Object.keys(changes),
        ...(nextEmailApproval !== undefined ? ["embeds"] : []),
      ]
      patchRows(
        registry,
        "messages",
        (row) => {
          if (row.channelId !== event.channelId) return row
          if (nextEmailApproval === undefined) return { ...row, ...changes }
          const existing = Array.isArray(row.embeds) ? row.embeds : []
          const isApproval = (item: unknown) =>
            Boolean(
              item
              && typeof item === "object"
              && (item as { kind?: unknown }).kind === "email_send_approval"
              && (item as { approvalId?: unknown }).approvalId === nextEmailApproval.approvalId,
            )
          const embeds = existing.some(isApproval)
            ? existing.map((item) => (isApproval(item) ? nextEmailApproval : item))
            : [...existing, nextEmailApproval]
          return { ...row, ...changes, embeds }
        },
        (row) => row.id === event.messageId && row.channelId === event.channelId,
        [event.messageId],
        fields,
      )
      return
    }
    case "community:message.delete": {
      applySoftDeletedMessageToDb(registry, {
        channelId: event.channelId,
        messageId: event.messageId,
        deletedAt: event.deletedAt,
        lastMessageAt: event.lastMessageAt,
      })
      return
    }
    case "community:reaction.add":
    case "community:reaction.remove":
      patchRows(
        registry,
        "messages",
        (row) => ({ ...row, reactions: applyMessageReaction((row as MessageRow & Msg).reactions, event.emoji, event.userId, event.type === "community:reaction.add", registry.accountId || null) }),
        (row) => row.id === event.messageId,
        [event.messageId],
        ["reactions", `reaction:${event.emoji}:${event.userId}`],
      )
      return
    case "community:channel.child_create": {
      const full = CommunityChannelResourceSchema.parse(event.channel)
      if (normalizeSidechatTopic(full.name)) {
        registry.runtime.ws.actions.setChannelTitle(full.id, full.name)
      }
      const parent = collectionRows(registry, "channels").find(row => row.id === event.parentChannelId)
      if (!parent || (parent.serverId === null && parent.type !== "group_dm" && parent.type !== "dm")) return
      if (full.serverId !== parent.serverId || full.parentChannelId !== parent.id || full.parentMessageId !== event.parentMessageId) throw new Error("Child channel scope mismatch")
      const existing = collectionRows(registry, "channels").find(row => row.id === full.id)
      upsertRows(registry, "channels", [canonicalChannelRow(full, existing)])
      if (registry.accountId) {
        upsertRows(
          registry,
          "channelMemberships",
          [canonicalChannelMembershipRow(event.channel.id, registry.accountId, "access", { source: "explicit" })],
        )
      }
      return
    }
    case "community:channel.child_update": {
      if (event.changes.name !== undefined) {
        registry.runtime.ws.actions.setChannelTitle(
          event.channelId,
          normalizeSidechatTopic(event.changes.name) || null,
        )
      }
      const archived = event.changes.archived === true || (event.changes.tags?.includes(FORUM_ARCHIVE_TAG) ?? false)
      patchRows(
        registry,
        "channels",
        (row) => ({
          ...row,
          ...(event.changes.name === undefined ? {} : { name: event.changes.name }),
          ...(event.changes.archived === undefined ? {} : { archived: event.changes.archived }),
          ...(event.changes.tags === undefined ? {} : { tags: event.changes.tags ?? [] }),
          ...(event.changes.lastMessageAt === undefined ? {} : { lastMessageAt: event.changes.lastMessageAt }),
          ...(event.changes.messageCount === undefined ? {} : { messageCount: event.changes.messageCount }),
          ...(archived ? { pinnedAt: null } : {}),
        }),
        (row) => row.id === event.channelId,
        [event.channelId],
        [...Object.keys(event.changes), ...(archived ? ["pinnedAt"] : [])],
      )
      return
    }
    case "community:server.update": {
      const serverChanges = event.changes.ownerId !== undefined
        ? { ...event.changes, isOwner: event.changes.ownerId === registry.accountId }
        : event.changes
      patchRows(
        registry,
        "servers",
        (row) => ({ ...row, ...serverChanges }),
        (row) => row.id === event.serverId,
        [event.serverId],
        Object.keys(serverChanges),
      )
      return
    }
    case "community:channel.create": {
      const existing = collectionRows(registry, "channels").find((row) => row.id === event.channel.id)
      const full = CommunityChannelResourceSchema.parse(event.channel)
      if (full.serverId !== event.serverId) throw new Error("Channel server mismatch")
      upsertRows(registry, "channels", [canonicalChannelRow(full, existing)])
      return
    }
    case "community:channel.update":
      if (event.changes.name !== undefined) {
        const wsState = registry.runtime.ws.get()
        const trackedChannel =
          wsState.channelTitleById.has(event.channelId)
          || event.serverId === null
          || [...wsState.botRuntimeById.values()].some((bot) =>
            bot.clones?.some((clone) => clone.id === event.channelId),
          )
        if (trackedChannel) {
          registry.runtime.ws.actions.setChannelTitle(
            event.channelId,
            normalizeSidechatTopic(event.changes.name) || null,
          )
        }
      }
      patchRows(
        registry,
        "channels",
        (row) => ({ ...row, ...event.changes }),
        (row) => row.id === event.channelId,
        [event.channelId],
        Object.keys(event.changes),
      )
      return
    case "community:channel.delete": {
      registry.runtime.ws.actions.deleteChannelTitles([event.channelId])
      const parent = event.parentChannelId
        ? collectionRows(registry, "channels").find((row) => row.id === event.parentChannelId)
        : undefined
      if (event.parentChannelId && event.parentMessageId && parent?.type === "forum") {
        purgeCommunityForumPost(registry, { childChannelId: event.channelId, openerMessageId: event.parentMessageId })
      } else purgeCommunityChannel(registry, event.channelId)
      return
    }
    case "community:channel.reorder": {
      const positionById = new Map(event.channels.map((row) => [row.id, row.position]))
      patchRows(
        registry,
        "channels",
        (row) => ({ ...row, position: positionById.get(row.id) ?? row.position }),
        (row) => row.serverId === event.serverId && positionById.has(row.id),
        positionById.keys(),
        ["position"],
      )
      return
    }
    case "community:channel.membership.change":
      return
    case "community:channel_pin.changed":
      patchRows(
        registry,
        "channels",
        (row) => ({ ...row, pinnedAt: event.pinnedAt }),
        (row) => row.id === event.channelId,
        [event.channelId],
        ["pinnedAt"],
      )
      return
    case "community:category.create":
      upsertRows(registry, "categories", [{
        id: event.category.id,
        serverId: event.serverId,
        name: event.category.name,
        position: event.category.position,
        private: event.category.private,
        creatorId: event.category.creatorId,
        pending: false,
      }])
      return
    case "community:category.update":
      patchRows(
        registry,
        "categories",
        (row) => ({ ...row, ...event.changes }),
        (row) => row.id === event.categoryId,
        [event.categoryId],
        Object.keys(event.changes),
      )
      return
    case "community:category.delete":
      deleteRows(
        registry,
        "categories",
        (row) => row.id === event.categoryId,
        [event.categoryId],
      )
      return
    case "community:category.reorder": {
      const positionById = new Map(event.categories.map((row) => [row.id, row.position]))
      patchRows(
        registry,
        "categories",
        (row) => ({ ...row, position: positionById.get(row.id) ?? row.position }),
        (row) => row.serverId === event.serverId && positionById.has(row.id),
        positionById.keys(),
        ["position"],
      )
      return
    }
    case "community:member.join": {
      upsertRows(registry, "serverMemberships", [{
        id: serverMembershipKey(event.serverId, event.member.userId),
        serverId: event.serverId,
        userId: event.member.userId,
        memberId: event.member.id,
        role: event.member.role,
        joinedAt: event.member.joinedAt,
        viewer: event.member.userId === registry.accountId,
      }])
      const memberPatch = {
        name: event.member.name,
        discriminator: event.member.discriminator,
        ...(event.member.avatar === undefined
          ? {}
          : { avatar: canonicalUserImage(event.member.userId, event.member.avatar, event.member.avatarVersion) }),
        avatarVersion: event.member.avatarVersion,
        ...(event.member.kind !== undefined ? { kind: event.member.kind } : {}),
      }
      void writeCommunityProfilePatches([
        patchProfilePreservingGlobalBot(
          registry,
          event.member.userId,
          memberPatch,
          () => communityUserProfilePatch(event.member.userId, memberPatch),
        ),
      ], registry, { event: true })
      return
    }
    case "community:member.leave": {
      void retireBotDirectoryScopes(registry, [{ kind: "bot-server", botId: event.userId, id: event.serverId }]).catch(error => console.error("Bot directory retirement failed", error))
      if (event.userId !== registry.accountId) {
        const channels = collectionRows(registry, "channels").filter((row) => row.serverId === event.serverId)
        const scopes = registry.runtime.ws.get().channelAccessScopes
        const channelIds = collectChannelScopeIds(queryClient, event.serverId)
        const notifyKeys = new Set(collectionRows(registry, "channelMemberships").filter((row) => channelIds.has(row.channelId) && row.userId === event.userId && row.relation === "notify").map((row) => row.id))
        for (const [scopeKey, users] of registry.runtime.ui.get().typingByScope) {
          const id = scopeKey.startsWith("ch:") ? scopeKey.slice(3) : null
          if (id && channelIds.has(id) && users.has(event.userId)
            && (channels.some((row) => row.id === id && row.type === "thread") || scopes.get(id)?.parentChannelId)) {
            notifyKeys.add(channelMembershipKey(id, event.userId, "notify"))
          }
        }
        deleteRows(
          registry,
          "serverMemberships",
          (row) => row.serverId === event.serverId && row.userId === event.userId,
          [serverMembershipKey(event.serverId, event.userId)],
        )
        deleteRows(registry, "channelMemberships", (row) => channelIds.has(row.channelId) && row.userId === event.userId && row.relation === "notify", notifyKeys)
        deleteRows(registry, "channelMemberships", (row) => channelIds.has(row.channelId) && row.userId === event.userId && row.relation === "access")
      }
      return
    }
    case "community:member.update": {
      const changeKeys = Object.keys(event.changes)
      if (changeKeys.length === 0 && event.userId) {
        maskCachedMemberQueriesForBot(registry, queryClient, event.userId, true, event.serverId)
        invalidateHiddenBotServerSurfaces(registry, queryClient, event.userId, event.serverId)
        evictAndScrubHiddenBotProfileCards(queryClient, event.userId, event.serverId)
        return
      }
      patchRows(
        registry,
        "serverMemberships",
        (row) => ({ ...row, ...event.changes }),
        (row) => row.serverId === event.serverId
          && (row.memberId === event.memberId || Boolean(event.userId && row.userId === event.userId)),
        event.userId ? [serverMembershipKey(event.serverId, event.userId)] : undefined,
        changeKeys,
      )
      return
    }
    case "community:status.update": {
      const isBotStatus =
        event.isBot === true
        || registry.collections.profiles.get(event.userId)?.kind === "bot"
        || registry.runtime.ws.get().botActivityById.has(event.userId)
      if (isBotStatus) {
        registry.runtime.ws.actions.setBotActivity(event.userId, event.statusEmoji, event.statusText)
        if (!isBotActivityActive(event.statusEmoji, event.statusText)) {
          clearTypingIndicatorForUser(queryClient, event.userId)
        }
      }
      projectProfilePatch(registry, event.userId, {
        status: {
          statusEmoji: event.statusEmoji,
          statusText: event.statusText,
        },
      })
      return
    }
    case "community:identity.update":
      projectProfilePatch(registry, event.userId, {
        avatar: {
          avatar: event.avatar,
          avatarVersion: event.avatarVersion,
        },
      })
      return
    case "community:profile.update": {
      const existingProfile = readCommunityCollectionRow(registry, "profiles", event.userId)
      const prevKind = existingProfile?.kind
      const isOwnedByViewer =
        existingProfile?.ownedByViewer === true
        || (
          existingProfile?.kind === "bot"
          && Boolean(existingProfile.ownerUserId)
          && existingProfile.ownerUserId === registry.accountId
        )
      const preserveOwnGlobalBot = event.kind === "human" && isOwnedByViewer
      if (!preserveOwnGlobalBot) {
        if (event.kind === "human") {
          registry.runtime.ws.actions.applyBotActivitySnapshot([event.userId], [])
        }
        projectProfilePatch(registry, event.userId, {
          identityAbout: {
            name: event.name,
            discriminator: event.discriminator,
            aboutMe: event.aboutMe,
            bannerColor: event.bannerColor,
            kind: event.kind,
            ownerUserId: event.ownerUserId,
          },
        })
      }
      const kindFlipped = prevKind !== undefined && prevKind !== event.kind
      const cachedHideHasBotState =
        event.kind === "human"
        && !preserveOwnGlobalBot
        && !kindFlipped
        && hasCachedBotStateForUser(registry, queryClient, event.userId)
      if (preserveOwnGlobalBot || kindFlipped || cachedHideHasBotState || event.kind === "bot") {
        const touchedMembers = maskCachedMemberQueriesForBot(
          registry,
          queryClient,
          event.userId,
          event.kind !== "bot",
        )
        if (event.kind === "human" && !preserveOwnGlobalBot) {
          invalidateHiddenBotServerSurfaces(registry, queryClient, event.userId)
          evictAndScrubHiddenBotProfileCards(queryClient, event.userId)
          return
        }
        const hasMaskedCard = event.kind === "bot" && queryClient
          .getQueryCache()
          .findAll({ queryKey: ["community", "profile", event.userId] })
          .some((q) => (q.state.data as CommunityUserCardRead | undefined)?.kind === "human")
        if (preserveOwnGlobalBot || kindFlipped || touchedMembers || hasMaskedCard) {
          void queryClient.invalidateQueries(
            { queryKey: ["community", "profile", event.userId] },
            { cancelRefetch: false },
          )
        }
      }
      return
    }
      default:
        return
    }
  })
}
