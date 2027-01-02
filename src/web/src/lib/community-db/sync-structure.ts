import { clearTypingIndicatorForDmPeer } from "@/lib/community/messages/typing"
import { readForumSidebarWindowResult } from "@/lib/community/forum-sidebar-window"
import { ZodError } from "zod"
import type { DM, CommunityProfilePatch } from "@/lib/community/models/people"
import { isGroupDmConversationItem, parseCommunityDmsRead, CommunityResourceBundleSchema, type CommunityResourceBundle, serverRailTopOrder, FORUM_ARCHIVE_TAG, CommunityChannelResourceSchema, CommunityResourceProfileSchema, CommunityMemberRelationSchema, type CommunityChannelResource, type CommunityMemberRelation, type CommunityResourceProfile, type CommunityMessageResource, type ServerRailProjection, type CommunityDmsRead as DmsResponse } from "@alook/shared"
import { ServerDirectorySnapshotSchema, recordServerDirectoryWindow, type ServerDirectorySnapshot } from "@/lib/community/channels/server-directory-window"
import { isOwnerServerDeleteScopeEvictionBlocked } from "@/lib/community/channels/eject-server"
import { notifyManager, type QueryClient } from "@tanstack/react-query"
import type { FoldersResponse, ServersResponse } from "@/lib/community/models/navigation"
import { communityKeys } from "@/lib/query-keys"
import { patchProfilePreservingGlobalBot } from "@/lib/community/social/profile-seed"
import { clearDmHasSidechatsFlag } from "@/lib/community/channels/dm-cache"
import type { ChannelRefDirectory } from "@/lib/community/messages/channel-ref"
import { getCommunityDbRegistry, type CommunityDbRegistry } from "./collections"
import { channelMembershipKey, canonicalChannelMembershipRow, channelLocalSchema, canonicalChannelRow, canonicalServerRow, folderItemKey, serverMembershipKey, serverMembershipSchema, strippedChannelResourceSchema, type CommunityCollectionRows, type CategoryRow, type ChannelMembershipRow, type ChannelRow, type FolderItemRow, type FolderRow, type FriendshipRow, type ServerMembershipRow, type ServerRow } from "./schema"
import { readCommunityCollectionRow, afterCommunityCollectionWrites } from "./write"
import type { CommunityThreadResources } from "@/lib/community/channels/forum-feed-window"
import { retireBotCaches, scrubProfileCards } from "@/lib/community/bots/bot-cache-lifecycle"
import { type CommunityFreshQueryProof, type SnapshotIngestMode, afterCanonicalWrites, assertCommunityLiveSnapshotTokenCurrent, canonicalEntityKey, canonicalRevisionState, collectionRows, deleteRows, ingestResourceProfiles, isProtectedFromQueryWrite, patchRows, pruneCanonicalTypingMembership, publishConfirmedFields, recordEventPatches, recordEventWrites, replaceRows, upsertRows, withCanonicalWriteContext, withCommunityQueryProof, writeCanonicalProfilePatches } from "./sync-internal"
import {
  collectChannelScopeIds,
  collectDirectBotHideCandidatesForFriendships,
  downgradeBotsWithoutVisibleSource,
  purgeCommunityChannel,
  purgeCommunityServer,
  reconcileNonServerFriendBotVisibility,
  retireCommunityChannelReading,
  retireCommunityNotificationScope,
} from "./sync-retire"
import { ingestMessages, publishCommunityEmbeddedMessages, validateCommunityMessagePublication } from "./sync-messages"

export function ingestServers(
  registry: CommunityDbRegistry,
  response: ServersResponse,
) {
  const currentServers = collectionRows(registry, "servers")
  const incomingServerIds = new Set(response.servers.map((server) => server.id))
  const removedServerIds = currentServers
    .filter((server) => !incomingServerIds.has(server.id))
    .map((server) => server.id)
  const servers: ServerRow[] = response.servers.map((server, position) => canonicalServerRow({
    id: server.id,
    position,
    name: server.name,
    discriminator: server.discriminator,
    description: server.description,
    ownerId: server.ownerId,
    icon: server.icon,
    official: server.official,
    badge: server.badge,
    isOwner: server.isOwner,
    invitePolicy: server.invitePolicy,
    privateChannelCreatePolicy: server.privateChannelCreatePolicy,
    defaultNotificationLevel: server.defaultNotificationLevel,
    theme: server.theme,
  }, registry.collections.servers.get(server.id)))
  const viewerId = registry.accountId
  const memberships: ServerMembershipRow[] = viewerId ? response.servers.map(server => serverMembershipSchema.parse({
    id: serverMembershipKey(server.id, viewerId), serverId: server.id, userId: viewerId, memberId: server.memberId, role: server.role, viewer: true,
  })) : []
  notifyManager.batch(() => {
    for (const serverId of removedServerIds) if (!isOwnerServerDeleteScopeEvictionBlocked(registry.queryClient, serverId)) purgeCommunityServer(registry, serverId)
    replaceRows(registry, "servers", servers, (row) => !isOwnerServerDeleteScopeEvictionBlocked(registry.queryClient, row.id))
    if (viewerId) {
      replaceRows(
        registry,
        "serverMemberships",
        memberships,
        (row) => row.viewer,
      )
    }
  })
}

export function ingestServerDetail(
  registry: CommunityDbRegistry,
  input: ServerDirectorySnapshot,
) {
  const detail = ServerDirectorySnapshotSchema.parse(input)
  const serverId = detail.server.id
  if (detail.categories.some(row => row.serverId !== serverId)
    || detail.channels.some(row => row.serverId !== serverId || row.parentChannelId !== null
      || row.categoryId !== null && !detail.categories.some(category => category.id === row.categoryId))) throw new Error("Directory resource scope mismatch")
  const categories = detail.categories.map(row => ({ ...row, pending: false }))
  const channels = detail.channels.map(row => canonicalChannelRow({ ...row, pending: false }, registry.collections.channels.get(row.id)))
  const previousIds = collectionRows(registry, "channels").filter(row => row.serverId === serverId && row.parentChannelId === null).map(row => row.id)
  const nextIds = new Set(channels.map(row => row.id))
  notifyManager.batch(() => {
    for (const id of previousIds) if (!nextIds.has(id)) purgeCommunityChannel(registry, id)
    upsertRows(registry, "servers", [canonicalServerRow(detail.server, registry.collections.servers.get(detail.server.id))])
    replaceRows(registry, "categories", categories, row => row.serverId === serverId)
    replaceRows(registry, "channels", channels, row => row.serverId === serverId && row.parentChannelId === null)
    void afterCommunityCollectionWrites(registry, () => { recordServerDirectoryWindow(registry, serverId) }, `directory:${serverId}`)
  })
}

const strippedChannelOpenerHintsSchema = channelLocalSchema.pick({ openerSeq: true, openerUnread: true }).strip()

function ingestChannelMetadata(
  registry: CommunityDbRegistry,
  input: unknown,
  proof?: CommunityFreshQueryProof,
) {
  const metadata = strippedChannelResourceSchema.parse(input)
  const hints = strippedChannelOpenerHintsSchema.parse(input)
  const existing = registry.collections.channels.get(metadata.id)
  const sidebarKey = metadata.serverId ? communityKeys.forumSidebarThreads(metadata.serverId) : null
  const sidebar = sidebarKey && !registry.queryClient.getQueryState(sidebarKey)?.isInvalidated
    && readForumSidebarWindowResult(registry.queryClient.getQueryData(sidebarKey))
  const openerArchived = sidebar && sidebar.window.accountId === registry.accountId && sidebar.window.serverId === metadata.serverId
    && metadata.type === "thread" && metadata.parentChannelId !== null && sidebar.window.parents.includes(metadata.parentChannelId)
    && sidebar.window.retained?.id === metadata.id && sidebar.window.retained.disposition === "opener-archived"
  const changes = { ...metadata, ...hints, pending: false,
    ...(openerArchived ? { tags: [...new Set([...(existing?.tags ?? []), FORUM_ARCHIVE_TAG])] } : {}),
  }
  if (proof && existing) {
    publishConfirmedFields(registry.queryClient, "channels", metadata.id, changes, proof)
  } else {
    upsertRows(registry, "channels", [canonicalChannelRow(changes, existing)])
  }
}

export function ingestDms(
  registry: CommunityDbRegistry,
  response: DmsResponse,
  mode: SnapshotIngestMode = "authoritative",
) {
  const viewerId = registry.accountId
  if (!viewerId) return
  response = parseCommunityDmsRead(response, viewerId)
  const currentDmIds = new Set(
    collectionRows(registry, "channels")
      .filter((row) => row.type === "dm" || row.type === "group_dm")
      .map((row) => row.id),
  )
  const currentDirectDmIds = new Set(
    collectionRows(registry, "channels")
      .filter((row) => row.type === "dm")
      .map((row) => row.id),
  )
  const channels: ChannelRow[] = []
  const directDmIds = new Set<string>()
  const dmsWithoutSidechats = new Set<string>()
  const dmMemberships: ChannelMembershipRow[] = []
  const groupViewerMemberships: ChannelMembershipRow[] = []
  const profilePatches: CommunityProfilePatch[] = []
  for (const dm of response.conversations) {
    if (isGroupDmConversationItem(dm)) {
      const channel = CommunityChannelResourceSchema.parse(dm.channel)
      const parsedPreviews = dm.memberPreviews.map((profile) => CommunityResourceProfileSchema.parse(profile))
      channels.push(canonicalChannelRow({
        ...channel,
        preview: dm.preview,
        memberCount: dm.memberCount,
        memberPreviewIds: parsedPreviews.map((profile) => profile.id),
        ...(dm.pinnedAt !== undefined ? { pinnedAt: dm.pinnedAt } : {}),
      }, registry.collections.channels.get(dm.id)))
      for (const parsedProfile of parsedPreviews) {
        profilePatches.push(patchProfilePreservingGlobalBot(registry, parsedProfile.id, parsedProfile))
      }
      const existingViewerMembership = registry.collections.channelMemberships.get(
        channelMembershipKey(dm.id, viewerId, "access"),
      )
      groupViewerMemberships.push(canonicalChannelMembershipRow(dm.id, viewerId, "access", {
        source: existingViewerMembership?.source ?? "explicit",
        ...(existingViewerMembership?.addedBy !== undefined ? { addedBy: existingViewerMembership.addedBy } : {}),
        ...(existingViewerMembership?.addedAt !== undefined ? { addedAt: existingViewerMembership.addedAt } : {}),
      }))
      continue
    }
    const channel = CommunityChannelResourceSchema.parse(dm.channel)
    const profile = CommunityResourceProfileSchema.parse(dm.profile)
    if (channel.id !== dm.id || channel.type !== "dm" || profile.id !== dm.userId
      || dm.memberships.length !== 2 || !dm.memberships.every(row => row.channelId === dm.id && row.relation === "access")
      || !dm.memberships.some(row => row.userId === viewerId) || !dm.memberships.some(row => row.userId === dm.userId)) throw new Error("DM resource scope mismatch")
    directDmIds.add(dm.id)
    if (!dm.hasSidechats) dmsWithoutSidechats.add(dm.id)
    channels.push(canonicalChannelRow({
      ...channel,
      preview: dm.preview,
      ...(dm.pinnedAt !== undefined ? { pinnedAt: dm.pinnedAt } : {}),
    }, registry.collections.channels.get(dm.id)))
    dmMemberships.push(...dm.memberships.map(row => canonicalChannelMembershipRow(row.channelId, row.userId, row.relation, {
      source: row.source,
    })))
    profilePatches.push(patchProfilePreservingGlobalBot(registry, profile.id, profile))
  }
  const dmIds = new Set(channels.map((row) => row.id))
  const authoritativeDirectDmIds = new Set([...currentDirectDmIds, ...directDmIds])
  const removedDmIds = [...currentDmIds].filter((channelId) => !dmIds.has(channelId))
  notifyManager.batch(() => {
    if (mode === "authoritative") {
      for (const channelId of removedDmIds) purgeCommunityChannel(registry, channelId)
      replaceRows(
        registry,
        "channels",
        channels,
        (row) => row.type === "dm"
          || row.type === "group_dm"
          || (
            row.serverId === null
            && row.type === "thread"
            && row.parentChannelId !== null
            && dmsWithoutSidechats.has(row.parentChannelId)
          ),
      )
      replaceRows(
        registry,
        "channelMemberships",
        dmMemberships,
        (row) => row.relation === "access" && authoritativeDirectDmIds.has(row.channelId),
      )
      if (groupViewerMemberships.length > 0) {
        upsertRows(registry, "channelMemberships", groupViewerMemberships)
      }
    } else {
      upsertRows(registry, "channels", channels)
      upsertRows(
        registry,
        "channelMemberships",
        [...dmMemberships, ...groupViewerMemberships],
      )
    }
    void writeCanonicalProfilePatches(registry, profilePatches)
  })
}

/**
 * Projects one locally confirmed DM summary before navigation. This is an
 * additive event write: it cannot remove sibling conversations, and its
 * revision fence prevents an older in-flight `/dms` snapshot from deleting
 * the destination before the route mounts.
 */

function activeCommunityRegistry(queryClient: QueryClient) {
  const registry = getCommunityDbRegistry(queryClient)
  const viewerId = registry?.accountId
  if (
    !registry
    || !viewerId
    || !registry.runtime.lifecycle.get().active
    || registry.runtime.ws.get().profileViewerId !== viewerId
  ) return null
  return { registry, viewerId }
}

export function publishCommunityDmSummary(
  queryClient: QueryClient,
  dm: DM,
) {
  const active = activeCommunityRegistry(queryClient)
  if (!active) return "no-registry" as const
  const { registry } = active
  return withCanonicalWriteContext(queryClient, { kind: "event" }, () => {
    const previous = registry.collections.channels.get(dm.id)
    if (!previous || (previous.type !== "dm" && previous.type !== "group_dm")) return "missing-resource" as const
    upsertRows(registry, "channels", [canonicalChannelRow({ ...previous, preview: dm.preview })])
    return "published" as const
  })
}

export function publishCommunityGroupDmCreated(
  queryClient: QueryClient,
  conversation: import("@alook/shared").CommunityGroupDmReadItem,
) {
  const active = activeCommunityRegistry(queryClient)
  if (!active) return "no-registry" as const
  const { registry, viewerId } = active
  const channel = CommunityChannelResourceSchema.parse(conversation.channel)
  const previews = conversation.memberPreviews.map((profile) => CommunityResourceProfileSchema.parse(profile))
  return withCanonicalWriteContext(queryClient, { kind: "event" }, () => {
    notifyManager.batch(() => {
      const existingScope = registry.runtime.ws.get().channelAccessScopes.get(conversation.id)
      if (!existingScope || (existingScope.generation === 0 && !existingScope.revoked)) {
        registry.runtime.ws.actions.rememberChannelAccess(null, conversation.id, null, { expectGrantEcho: true })
      }
      upsertRows(registry, "channels", [canonicalChannelRow({
        ...channel,
        preview: conversation.preview,
        memberCount: conversation.memberCount,
        memberPreviewIds: previews.map((profile) => profile.id),
      }, registry.collections.channels.get(conversation.id))], ["id"])
      upsertRows(registry, "channelMemberships", [
        canonicalChannelMembershipRow(conversation.id, viewerId, "access", { source: "explicit" }),
      ])
      void writeCanonicalProfilePatches(
        registry,
        previews.map((profile) => patchProfilePreservingGlobalBot(registry, profile.id, profile)),
      )
    })
    return "published" as const
  })
}

export function ingestFolders(
  registry: CommunityDbRegistry,
  response: FoldersResponse,
) {
  const folders: FolderRow[] = response.folders.map((folder) => ({
    id: folder.id,
    name: folder.name,
  }))
  const items: FolderItemRow[] = response.folders.flatMap((folder) => (
    folder.servers.map((server, position) => ({
      id: folderItemKey(folder.id, server.id),
      folderId: folder.id,
      serverId: server.id,
      position,
    }))
  ))
  notifyManager.batch(() => {
    if (Object.hasOwn(response, "topOrder")) replaceRows(registry, "serverRail", response.topOrder ? [{ id: "account", entries: response.topOrder }] : [], () => true)
    replaceRows(registry, "folders", folders, () => true)
    replaceRows(registry, "folderItems", items, () => true)
  })
}

export function publishCommunityServerRailCommit(queryClient: QueryClient, projection: ServerRailProjection, proof: CommunityFreshQueryProof) {
  return withCommunityQueryProof(queryClient, proof, (registry) => {
    if (projection.reorderTopLevel) replaceRows(registry, "serverRail", [{ id: "account", entries: serverRailTopOrder(projection.after) }], () => true)
    const affected = new Set([...projection.affectedFolderIds, ...projection.createdFolders.map((row) => row.id)])
    const folders = projection.after.folderIds.filter((id) => affected.has(id)).map((id) => ({ id, name: projection.after.folders[id]!.name }))
    const knownServers = new Set(collectionRows(registry, "servers").map((row) => row.id))
    const allowed = new Set(collectionRows(registry, "serverMemberships").filter((row) => row.viewer && row.userId === registry.accountId && knownServers.has(row.serverId)).map((row) => row.serverId))
    const items = folders.flatMap((folder) => projection.after.folders[folder.id]!.serverIds.filter((serverId) => allowed.has(serverId)).map((serverId, position) => ({ id: folderItemKey(folder.id, serverId), folderId: folder.id, serverId, position })))
    notifyManager.batch(() => {
      replaceRows(registry, "folders", folders, (row) => affected.has(row.id))
      replaceRows(registry, "folderItems", items, (row) => affected.has(row.folderId))
    })
    return "published" as const
  })
}

export function publishCommunityResourceBundle(queryClient: QueryClient, resources: CommunityResourceBundle, proof: CommunityFreshQueryProof,
  messageReferences?: readonly { id: string; channelId: string }[]) {
  return withCommunityQueryProof(queryClient, proof, registry => {
    const bundle = CommunityResourceBundleSchema.parse(resources)
    if (messageReferences) {
      const messages = new Map(bundle.messages.map(message => [message.id, message]))
      const roots = messageReferences.flatMap(ref => {
        const message = messages.get(ref.id)
        return message?.channelId === ref.channelId ? [message] : []
      })
      const rootIds = new Set(messageReferences.map(ref => ref.id))
      if (rootIds.size !== messageReferences.length || roots.length !== messageReferences.length
        || bundle.messages.some(message => !rootIds.has(message.id)
          && !roots.some(root => root.channelId === message.channelId && root.replyToId === message.id))) {
        throw new ZodError([{ code: "custom", path: ["messages"], message: "Message window resource closure mismatch" }])
      }
    }
    return ingestCommunityResources(registry, bundle)
  })
}

export function ingestCommunityResources(
  registry: CommunityDbRegistry,
  input: CommunityResourceBundle,
  options?: { alreadyValidated?: boolean },
) {
  const resources = options?.alreadyValidated ? input : CommunityResourceBundleSchema.parse(input)
  if (resources.viewerId !== registry.accountId) throw new Error("Attention account mismatch")
  validateCommunityMessagePublication(registry, resources.messages, resources.profiles, { alreadyValidated: true })
  registry.runtime.ws.actions.grantResourcesAccess(
    resources.servers.map((server) => server.id),
    resources.channels.map((channel) => ({
      serverId: channel.serverId,
      channelId: channel.id,
      parentChannelId: channel.parentChannelId ?? undefined,
    })),
  )
  upsertRows(
    registry,
    "servers",
    resources.servers.map((server) => canonicalServerRow(server, registry.collections.servers.get(server.id))),
  )
  upsertRows(registry, "serverMemberships", resources.serverMemberships.map(row => ({
    ...registry.collections.serverMemberships.get(serverMembershipKey(row.serverId, row.userId)),
    ...row, id: serverMembershipKey(row.serverId, row.userId), viewer: true,
  })))
  if (resources.categories?.length) upsertRows(registry, "categories", resources.categories.map(row => ({ ...row, pending: false })))
  upsertRows(registry, "channels", resources.channels.map(row => canonicalChannelRow(row, registry.collections.channels.get(row.id))))
  upsertRows(registry, "channelMemberships", [
    ...resources.memberships.map(row => canonicalChannelMembershipRow(row.channelId, row.userId, row.relation, { source: row.source })),
    ...(resources.dmPeers ?? []).map(row => canonicalChannelMembershipRow(row.channelId, row.userId, "access", { source: "added" })),
  ])
  void writeCanonicalProfilePatches(
    registry,
    resources.profiles.map((row) => patchProfilePreservingGlobalBot(registry, row.id, row)),
  )
  if (resources.messages.length > 0) {
    const channelIds = new Set(resources.channels.map((channel) => channel.id))
    ingestMessages(registry, channelIds, resources.messages, resources.profiles, { alreadyValidated: true })
  }
}

export function publishCommunityMembersSnapshot(queryClient: QueryClient, serverId: string, members: readonly { id: string; userId: string; role: string }[], proof: CommunityFreshQueryProof) {
  return withCommunityQueryProof(queryClient, proof, (registry) => {
    const previous = new Map(collectionRows(registry, "serverMemberships").map((row) => [row.id, row]))
    upsertRows(registry, "serverMemberships", members.map((member) => {
      const id = serverMembershipKey(serverId, member.userId)
      return { ...previous.get(id), id, serverId, userId: member.userId, memberId: member.id, role: member.role, viewer: member.userId === registry.accountId }
    }))
  })
}

export function publishCommunityChannelMembersSnapshot(queryClient: QueryClient, serverId: string | null, channelId: string, relation: CommunityMemberRelation["relation"], members: readonly CommunityMemberRelation[], proof: CommunityFreshQueryProof, profiles: readonly CommunityResourceProfile[] = [], options?: { append?: boolean }) {
  return withCommunityQueryProof(queryClient, proof, (registry) => {
    const fullProfiles = profiles.map(profile => CommunityResourceProfileSchema.parse(profile))
    const relations = members.map(member => CommunityMemberRelationSchema.parse(member))
    if (relations.some(member => member.channelId !== channelId || member.relation !== relation)) throw new Error("Member resource scope mismatch")
    if (serverId) void publishCommunityMembersSnapshot(queryClient, serverId, relations.flatMap((member) => member.role === null || member.memberId === null ? [] : [{ ...member, id: member.memberId, role: member.role }]), proof)
    ingestResourceProfiles(registry, fullProfiles, proof)
    const rows = relations.map((member) => canonicalChannelMembershipRow(channelId, member.userId, relation, {
      source: member.source,
      ...(member.addedBy !== undefined ? { addedBy: member.addedBy } : {}),
      ...(member.addedAt !== undefined ? { addedAt: member.addedAt } : {}),
    }))
    if (options?.append) {
      upsertRows(registry, "channelMemberships", rows)
    } else {
      replaceRows(
        registry,
        "channelMemberships",
        rows,
        (row) => row.channelId === channelId && row.relation === relation,
      )
    }
    const existingChannel = registry.collections.channels.get(channelId)
    if (existingChannel?.type === "group_dm" && relation === "access") {
      upsertRows(registry, "channels", [canonicalChannelRow({
        ...existingChannel,
        memberCount: relations.length,
        memberPreviewIds: relations.slice(0, 4).map((member) => member.userId),
      }, existingChannel)])
    }
    pruneCanonicalTypingMembership(registry, { channelId, relation })
  })
}

export function publishCommunityMemberRole(queryClient: QueryClient, memberKey: string, memberId: string, role: string, proof: CommunityFreshQueryProof) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const row = collectionRows(proof.token.registry!, "serverMemberships").find((row) => row.id === memberKey)
  if (!row || row.memberId !== memberId) return false
  return publishConfirmedFields(queryClient, "serverMemberships", memberKey, { role }, proof)
}

export function publishCommunityMemberRemoval(queryClient: QueryClient, memberKey: string, memberId: string, proof: CommunityFreshQueryProof) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const registry = proof.token.registry!
  if (!collectionRows(registry, "serverMemberships").some((row) => row.id === memberKey && row.memberId === memberId)) return false
  return withCanonicalWriteContext(queryClient, { kind: "event" }, () => {
    const member = collectionRows(registry, "serverMemberships").find(row => row.id === memberKey && row.memberId === memberId)!
    const channelIds = collectChannelScopeIds(queryClient, member.serverId)
    const notifyKeys = new Set(collectionRows(registry, "channelMemberships").filter((row) => channelIds.has(row.channelId) && row.userId === member.userId && row.relation === "notify").map((row) => row.id))
    void retireBotCaches(registry, [{ kind: "bot-server", botId: member.userId, id: member.serverId }])
    deleteRows(registry, "serverMemberships", (row) => row.id === memberKey && row.memberId === memberId, [memberKey], [memberKey])
    deleteRows(registry, "channelMemberships", (row) => channelIds.has(row.channelId) && row.userId === member.userId && row.relation === "notify", notifyKeys)
    deleteRows(registry, "channelMemberships", (row) => channelIds.has(row.channelId) && row.userId === member.userId && row.relation === "access")
    scrubProfileCards(queryClient, communityKeys.profile(member.userId, member.serverId), true)
    downgradeBotsWithoutVisibleSource(registry, [member.userId])
    return true
  })
}

export function publishCommunityChannelMetadata(
  queryClient: QueryClient,
  publication: {
    metadata: CommunityChannelResource
    proof: CommunityFreshQueryProof
  },
) {
  return withCommunityQueryProof(queryClient, publication.proof, (registry) => {
    ingestChannelMetadata(registry, publication.metadata, publication.proof)
    const viewerId = registry.accountId
    if (viewerId) {
      upsertRows(
        registry,
        "channelMemberships",
        [canonicalChannelMembershipRow(publication.metadata.id, viewerId, "access", { source: "explicit" })],
      )
    }
    return "published" as const
  })
}

export function publishCommunityChannelDirectory(
  queryClient: QueryClient,
  publication: {
    directory: ChannelRefDirectory
    resources: CommunityResourceBundle
    proof: CommunityFreshQueryProof
  },
) {
  return withCommunityQueryProof(queryClient, publication.proof, (registry) => {
    const resourceServerIds = new Set(publication.resources.servers.map((row) => row.id))
    const resourceChannelServerById = new Map(publication.resources.channels.map((row) => [row.id, row.serverId]))
    const hasMismatch = publication.directory.some(
      (server) =>
        !resourceServerIds.has(server.id)
        || server.channels.some((channel) => resourceChannelServerById.get(channel.id) !== server.id),
    )
    if (hasMismatch) throw new Error("Channel directory resource closure mismatch")
    ingestCommunityResources(registry, publication.resources)
    return "published" as const
  })
}

export type CommunityForumSidebarChannel = CommunityChannelResource & { activityAt: string; unread: boolean; participating: boolean }

export type CommunityForumSidebarOpener = CommunityMessageResource

export function publishCommunityForumSidebar(
  queryClient: QueryClient,
  publication: {
    serverId: string
    resources: CommunityResourceBundle
    channels: CommunityForumSidebarChannel[]
    openers: CommunityForumSidebarOpener[]
    negativeRetain?: {
      id: string
      disposition: "opener-archived" | "genuine-negative"
    } | null
    proof: CommunityFreshQueryProof
  },
) {
  return withCommunityQueryProof(queryClient, publication.proof, (registry) => {
    const resourceChannelsById = new Map(publication.resources.channels.map((row) => [row.id, row]))
    const hasMismatch = publication.channels.some((channel) => {
      const row = resourceChannelsById.get(channel.id)
      return channel.serverId !== publication.serverId
        || channel.type !== "thread"
        || !row
        || row.parentChannelId !== channel.parentChannelId
        || row.parentMessageId !== channel.parentMessageId
    })
    if (hasMismatch) throw new Error("Forum sidebar scope mismatch")
    ingestCommunityResources(registry, publication.resources)
    const viewerId = registry.accountId
    for (const channel of publication.channels) {
      if (!channel.participating || channel.archived) continue
      const current = registry.collections.channels.get(channel.id)
      if (current?.tags.includes(FORUM_ARCHIVE_TAG)) publishConfirmedFields(queryClient, "channels", channel.id, { tags: current.tags.filter(tag => tag !== FORUM_ARCHIVE_TAG) }, publication.proof)
    }
    if (publication.negativeRetain) {
      const { id, disposition } = publication.negativeRetain
      if (disposition === "opener-archived") {
        const target = collectionRows(registry, "channels")
          .find((row) => row.id === id && row.serverId === publication.serverId && row.type === "thread")
        if (target && !target.tags.includes(FORUM_ARCHIVE_TAG)) {
          publishConfirmedFields(queryClient, "channels", id, {
            tags: [...target.tags, FORUM_ARCHIVE_TAG],
          }, publication.proof)
        }
      } else {
        deleteRows(
          registry,
          "channelMemberships",
          (row) => row.channelId === id
            && row.userId === viewerId
            && row.relation === "notify",
        )
      }
      retireCommunityNotificationScope(registry, id)

    }
    return "published" as const
  })
}

export function patchCanonicalCommunityChannel(
  queryClient: QueryClient,
  channelId: string,
  patch: (row: ChannelRow) => ChannelRow,
  eventFields?: readonly string[],
) {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) return false
  return withCanonicalWriteContext(queryClient, { kind: "event" }, () => patchRows(
    registry,
    "channels",
    patch,
    (row) => row.id === channelId,
    undefined, eventFields, [channelId],
  ))
}

export function isCommunityChannelSnapshotCurrent(queryClient: QueryClient, channelId: string, proof: CommunityFreshQueryProof) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  return (canonicalRevisionState(queryClient).entityRevisions.get(canonicalEntityKey("channels", channelId)) ?? 0) <= proof.token.canonicalRevision
}

export function publishCommunityChannelPatch(
  queryClient: QueryClient,
  channelId: string,
  patch: (row: ChannelRow) => ChannelRow,
  proof: CommunityFreshQueryProof,
) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const registry = proof.token.registry!
  const row = collectionRows(registry, "channels").find((row) => row.id === channelId)
  if (!row) return false
  const next = patch(row)
  const changes = Object.fromEntries(Object.entries(next).filter(([key, value]) => !Object.is(value, row[key as keyof ChannelRow])))
  return publishConfirmedFields(queryClient, "channels", channelId, changes, proof)
}

export function publishCommunityServerFields(
  queryClient: QueryClient,
  serverId: string,
  changes: Partial<Pick<
    ServerRow,
    | "name"
    | "description"
    | "icon"
    | "ownerId"
    | "isOwner"
    | "invitePolicy"
    | "privateChannelCreatePolicy"
    | "defaultNotificationLevel"
    | "theme"
  >>,
  proof: CommunityFreshQueryProof,
) {
  return publishConfirmedFields(queryClient, "servers", serverId, changes, proof)
}

export function publishCommunityChannelFields(
  queryClient: QueryClient,
  channelId: string,
  changes: Partial<Pick<ChannelRow, "name" | "categoryId" | "position" | "postingPolicy" | "botDefaultPermission" | "pinnedAt">>,
  proof: CommunityFreshQueryProof,
) {
  return publishConfirmedFields(queryClient, "channels", channelId, changes, proof)
}

export function publishCommunityCategoryFields(
  queryClient: QueryClient,
  categoryId: string,
  changes: Partial<Pick<CategoryRow, "name" | "position">>,
  proof: CommunityFreshQueryProof,
) {
  return publishConfirmedFields(queryClient, "categories", categoryId, changes, proof)
}

export function publishCommunityForumFeed(queryClient: QueryClient, forumChannelId: string, input: CommunityThreadResources, proof: CommunityFreshQueryProof) {
  return withCommunityQueryProof(queryClient, proof, (registry) => notifyManager.batch(() => {
    if (input.channelId !== forumChannelId || input.channel.id !== forumChannelId
      || input.threads.some(thread => thread.parentChannelId !== forumChannelId || thread.serverId !== input.channel.serverId)) {
      throw new Error("Thread resource scope mismatch")
    }
    validateCommunityMessagePublication(registry, input.included.messages, input.included.profiles)
    const previewByChannelId = new Map<string, CommunityMessageResource>()
    for (const message of input.included.previews) {
      if (!previewByChannelId.has(message.channelId)) previewByChannelId.set(message.channelId, message)
    }
    const tagsByMessageId = new Map<string, string[]>()
    for (const row of input.included.tags) {
      const list = tagsByMessageId.get(row.messageId)
      if (list) list.push(row.tag)
      else tagsByMessageId.set(row.messageId, [row.tag])
    }
    const participantCountByChannelId = new Map<string, number>()
    for (const row of input.included.participantCounts) {
      participantCountByChannelId.set(row.channelId, row.count)
    }
    const rows = input.threads.map((thread) => {
      const first = previewByChannelId.get(thread.id)
      return canonicalChannelRow({
        ...thread, type: "thread", serverId: input.channel.serverId, parentChannelId: forumChannelId,
        pinnedAt: thread.pinnedAt ?? null,
        pending: false,
        tags: thread.parentMessageId ? (tagsByMessageId.get(thread.parentMessageId) ?? []) : [],
        firstMessageId: input.channel.type === "forum" ? first?.id || null : null,
        participantCount: participantCountByChannelId.get(thread.id) ?? 0,
      }, registry.collections.channels.get(thread.id))
    })
    if (input.channel.type === "dm" && !input.page.hasMore) {
      const isDmChild = (row: ChannelRow) =>
        row.serverId === null && row.type === "thread" && row.parentChannelId === forumChannelId
      replaceRows(registry, "channels", rows, isDmChild)
      if (
        rows.length === 0
        && !collectionRows(registry, "channels").some((row) => isDmChild(row) && !row.archived)
      ) {
        clearDmHasSidechatsFlag(queryClient, forumChannelId)
      }
    } else {
      upsertRows(registry, "channels", rows)
    }
    ingestResourceProfiles(registry, input.included.profiles, proof)
    void publishCommunityEmbeddedMessages(queryClient, { entries: input.included.messages.map((message) => ({ channelId: message.channelId, message })), profiles: input.included.profiles, proof })
    if (input.channel.serverId) void publishCommunityMembersSnapshot(queryClient, input.channel.serverId, input.included.members.flatMap(member => member.memberId === null || member.role === null ? [] : [{ id: member.memberId, userId: member.userId, role: member.role }]), proof)
    upsertRows(registry, "channelMemberships", input.included.members.map((member) => canonicalChannelMembershipRow(member.channelId, member.userId, member.relation, { source: member.source })))
  }))
}

export function publishCommunityForumTags(queryClient: QueryClient, threadId: string, tags: string[], proof: CommunityFreshQueryProof) {
  const archived = tags.includes(FORUM_ARCHIVE_TAG)
  return publishConfirmedFields(
    queryClient,
    "channels",
    threadId,
    { tags, archived, ...(archived ? { pinnedAt: null } : {}) },
    proof,
  )
}

function unblockedAcceptedUserIds(rows: readonly FriendshipRow[]): Set<string> {
  const blocked = new Set(rows.filter((row) => row.kind === "blocked").map((row) => row.userId))
  return new Set(rows.filter((row) => row.kind === "accepted" && !blocked.has(row.userId)).map((row) => row.userId))
}

export function publishCommunityFriendships(
  queryClient: QueryClient,
  rows: FriendshipRow[],
  proof: CommunityFreshQueryProof,
) {
  return withCommunityQueryProof(queryClient, proof, (registry) => notifyManager.batch(() => {
    const state = canonicalRevisionState(queryClient)
    const prevRows = collectionRows(registry, "friendships")
    const prevAccepted = unblockedAcceptedUserIds(prevRows)
    const previous = prevRows.filter((row) => row.kind === "incoming" || row.kind === "outgoing")
    replaceRows(
      registry,
      "friendships",
      rows.filter((row) => (
        state.entityRevisions.get(canonicalEntityKey("friendships", `user:${row.userId}`)) ?? 0
      ) <= proof.token.canonicalRevision),
      () => true,
    )
    const nextRows = collectionRows(registry, "friendships")
    const nextAccepted = unblockedAcceptedUserIds(nextRows)
    const pending = new Set(
      nextRows.filter((row) => row.kind === "incoming" || row.kind === "outgoing").map((row) => row.id),
    )
    retireCanonicalFriendRequests(registry, previous.filter((row) => !pending.has(row.id)).map((row) => row.id))
    const hideIds = collectDirectBotHideCandidatesForFriendships(registry, nextAccepted)
    for (const uid of prevAccepted) {
      if (!nextAccepted.has(uid)) hideIds.add(uid)
    }
    for (const uid of hideIds) reconcileNonServerFriendBotVisibility(registry, uid, "hide")
    for (const uid of nextAccepted) {
      if (!prevAccepted.has(uid) && registry.collections.profiles.get(uid)?.kind !== "human") {
        reconcileNonServerFriendBotVisibility(registry, uid, "restore")
      }
    }
  }))
}

export function upsertCommunityAcceptedFriendships(queryClient: QueryClient, rows: FriendshipRow[], proof: CommunityFreshQueryProof) {
  return withCommunityQueryProof(queryClient, proof, (registry) => notifyManager.batch(() => {
    const state = canonicalRevisionState(queryClient)
    const accepted = rows.filter((row) => (state.entityRevisions.get(canonicalEntityKey("friendships", `user:${row.userId}`)) ?? 0) <= proof.token.canonicalRevision)
    upsertRows(registry, "friendships", accepted)
  }))
}

export function removeSettledCommunityFriendCommands(queryClient: QueryClient, ids: readonly string[]) {
  const cache = queryClient.getMutationCache()
  for (const mutation of cache.findAll({ mutationKey: ["community", "friend-request"], predicate: (entry) => entry.state.status !== "pending" && ids.includes((entry.state.variables as { friendshipId?: string } | undefined)?.friendshipId ?? "") })) cache.remove(mutation)
}

export function retireCanonicalFriendRequests(registry: CommunityDbRegistry, ids: readonly string[]) {
  const eligible = new Set(ids.filter((id) => !isProtectedFromQueryWrite(registry, "friendships", id)))
  if (!eligible.size) return
  const items = collectionRows(registry, "attentionItems").filter((row) => row.kind === "friend_request" && eligible.has(row.sourceId) && !isProtectedFromQueryWrite(registry, "attentionItems", row.id))
  const present = new Set(collectionRows(registry, "friendships").filter((row) => eligible.has(row.id) && row.kind === "accepted").map((row) => row.id))
  withCanonicalWriteContext(registry.queryClient, { kind: "event" }, () => {
    deleteRows(registry, "friendships", (row) => eligible.has(row.id) && (row.kind === "incoming" || row.kind === "outgoing"), [...eligible].filter((id) => !present.has(id)))
    recordEventPatches<FriendshipRow>(registry, "friendships", present, (row) => ({ ...row, kind: "accepted" }), present, ["kind"])
    const attentionIds = new Set([...items.map((row) => row.id), ...[...eligible].map((id) => `friend_request:${id}`)])
    deleteRows(registry, "attentionItems", (row) => attentionIds.has(row.id), attentionIds)
  })
  removeSettledCommunityFriendCommands(registry.queryClient, [...eligible])
}

export function publishCommunityFriendDecision(queryClient: QueryClient, friendshipId: string, action: "accept" | "reject" | "remove", proof: CommunityFreshQueryProof) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const registry = proof.token.registry!
  if (action === "accept") publishConfirmedFields(queryClient, "friendships", friendshipId, { kind: "accepted" as const, needsOwnerApproval: null }, proof)
  else if ((canonicalRevisionState(queryClient).entityRevisions.get(canonicalEntityKey("friendships", friendshipId)) ?? 0) <= proof.token.canonicalRevision) withCanonicalWriteContext(queryClient, { kind: "event" }, () => deleteRows(registry, "friendships", (row) => row.id === friendshipId, [friendshipId], [friendshipId]))
  withCanonicalWriteContext(queryClient, { kind: "event" }, () => deleteRows(registry, "attentionItems", (row) => row.kind === "friend_request" && row.sourceId === friendshipId))
  removeSettledCommunityFriendCommands(queryClient, [friendshipId])
}

export function applyCommunityDmBlockAccess(registry: CommunityDbRegistry, peerUserId: string, blocked: boolean) {
  if (peerUserId === registry.accountId) return
  const memberships = collectionRows(registry, "channelMemberships")
  const peerChannels = new Set(memberships.filter((row) => row.userId === peerUserId && row.relation === "access").map((row) => row.channelId))
  const viewerChannels = new Set(memberships.filter((row) => row.userId === registry.accountId && row.relation === "access").map((row) => row.channelId))
  const ids = new Set(collectionRows(registry, "channels")
    .filter((row) => row.type === "dm" && row.serverId === null && peerChannels.has(row.id) && viewerChannels.has(row.id))
    .map((row) => row.id))
  withCanonicalWriteContext(registry.queryClient, { kind: "event" }, () => notifyManager.batch(() => {
    for (const id of ids) {
      if (blocked) retireCommunityChannelReading(registry, id, { reason: "read-denied", serverId: null, denialCode: "blocked" })
      else registry.runtime.ws.actions.beginChannelMembershipChange(null, id)
    }
  }))
  if (blocked) clearTypingIndicatorForDmPeer(registry.queryClient, peerUserId, ids)
}

export function publishCommunityFriendBlock(queryClient: QueryClient, userId: string, blocked: boolean, proof: CommunityFreshQueryProof) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const registry = proof.token.registry!, state = canonicalRevisionState(queryClient)
  if ((state.entityRevisions.get(canonicalEntityKey("friendships", `user:${userId}`)) ?? 0) > proof.token.canonicalRevision) return
  const retired = blocked ? collectionRows(registry, "friendships").filter((row) => row.userId === userId).map((row) => row.id) : []
  withCanonicalWriteContext(queryClient, { kind: "event" }, () => notifyManager.batch(() => {
    recordEventWrites(registry, "friendships", [`user:${userId}`])
    deleteRows(registry, "friendships", (row) => row.userId === userId && (blocked || row.kind === "blocked"))
    if (blocked) {
      upsertRows(registry, "friendships", [{ id: `blocked:${userId}`, userId, kind: "blocked" }])
      deleteRows(registry, "attentionItems", (row) => row.kind === "friend_request" && row.actorUserId === userId)
    }
  }))
  removeSettledCommunityFriendCommands(queryClient, retired)
}

function publishCreatedTreeRow<N extends "channels" | "categories">(
  queryClient: QueryClient,
  name: N,
  row: CommunityCollectionRows[N],
  proof: CommunityFreshQueryProof,
) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const registry = proof.token.registry!
  const existing = readCommunityCollectionRow(registry, name, row.id)
  if (!existing) void withCommunityQueryProof(queryClient, proof, (owner) => upsertRows(owner, name, [row]))
  void afterCanonicalWrites(registry, () => {
  if (readCommunityCollectionRow(registry, name, row.id)) {
    withCanonicalWriteContext(queryClient, { kind: "event" }, () => recordEventWrites(registry, name, [row.id]))
  }
  })
}

export function publishCommunityCreatedChannel(queryClient: QueryClient, input: Parameters<typeof canonicalChannelRow>[0], proof: CommunityFreshQueryProof) {
  return withCommunityQueryProof(queryClient, proof, (registry) => {
  const existing = proof.token.registry!.collections.channels.get(input.id)
  const row = canonicalChannelRow(input, existing)
  publishCreatedTreeRow(queryClient, "channels", row, proof)
  if (existing && existing.openerSeq === undefined && row.openerSeq !== undefined) {
    withCanonicalWriteContext(queryClient, { kind: "event" }, () => upsertRows(
      registry, "channels", [{ ...existing, openerSeq: row.openerSeq }],
    ))
  }
  void afterCanonicalWrites(registry, () => {
  if (!registry.accountId || !readCommunityCollectionRow(registry, "channels", row.id)) return
  withCanonicalWriteContext(queryClient, { kind: "event" }, () => upsertRows(
    registry, "channelMemberships", [canonicalChannelMembershipRow(row.id, registry.accountId!, "access", { source: "inherited" })],
  ))
  })
  })
}

export function publishCommunityDmCreated(
  queryClient: QueryClient,
  input: { id: string; peerUserId: string; createdAt?: string; lastMessageAt?: string | null },
  proof: CommunityFreshQueryProof,
) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const registry = proof.token.registry!
  if (!registry.accountId) return
  const existing = registry.collections.channels.get(input.id)
  const createdAt = input.createdAt ?? existing?.createdAt ?? new Date().toISOString()
  const row = canonicalChannelRow({
    id: input.id,
    type: "dm",
    serverId: null,
    categoryId: null,
    name: null,
    topic: existing?.topic ?? "",
    parentChannelId: null,
    parentMessageId: null,
    creatorId: existing?.creatorId ?? null,
    position: existing?.position ?? 0,
    archived: existing?.archived ?? false,
    createdAt,
    lastMessageAt: input.lastMessageAt !== undefined ? input.lastMessageAt : (existing?.lastMessageAt ?? null),
    messageCount: existing?.messageCount ?? 0,
    pending: false,
  }, existing)
  withCanonicalWriteContext(queryClient, { kind: "event" }, () => {
    notifyManager.batch(() => {
      const existingScope = registry.runtime.ws.get().channelAccessScopes.get(input.id)
      if (!existingScope || (existingScope.generation === 0 && !existingScope.revoked)) {
        registry.runtime.ws.actions.rememberChannelAccess(null, input.id, null, { expectGrantEcho: true })
      }
      upsertRows(registry, "channels", [row])
      const memberIds = [
        registry.accountId!,
        ...(input.peerUserId && input.peerUserId !== registry.accountId ? [input.peerUserId] : []),
      ]
      upsertRows(
        registry,
        "channelMemberships",
        memberIds.map((userId) => canonicalChannelMembershipRow(input.id, userId, "access", { source: "added" })),
      )
    })
  })
}

export function publishCommunityCreatedCategory(queryClient: QueryClient, row: CategoryRow, proof: CommunityFreshQueryProof) {
  return withCommunityQueryProof(queryClient, proof, () => publishCreatedTreeRow(queryClient, "categories", row, proof))
}

export function publishCommunityDeletedCategory(queryClient: QueryClient, categoryId: string, proof: CommunityFreshQueryProof) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  withCanonicalWriteContext(queryClient, { kind: "event" }, () => deleteRows(proof.token.registry!, "categories", (row) => row.id === categoryId, [categoryId], [categoryId]))
}

export function publishCommunityServerMembershipRemoval(queryClient: QueryClient, serverId: string, proof: CommunityFreshQueryProof) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, proof.token, proof.signal)
  const registry = proof.token.registry!
  withCanonicalWriteContext(queryClient, { kind: "event" }, () => deleteRows(
    registry, "serverMemberships", (row) => row.serverId === serverId && row.viewer && row.userId === registry.accountId,
  ))
}

export function removeCanonicalCommunityChannelMembership(
  queryClient: QueryClient,
  channelId: string,
  relation: "access" | "notify",
) {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry?.accountId) return false
  withCanonicalWriteContext(queryClient, { kind: "event" }, () => {
    deleteRows(registry, "channelMemberships", row => row.channelId === channelId && row.userId === registry.accountId && row.relation === relation)
    if (relation === "notify") retireCommunityNotificationScope(registry, channelId)
  })
  return true
}

export function setCanonicalCommunityChannelMembership(
  queryClient: QueryClient,
  channelId: string,
  relation: "access" | "notify",
  present: boolean,
  options?: { event?: boolean },
) {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry?.accountId) return false
  return setCanonicalCommunityChannelMember(queryClient, channelId, registry.accountId, relation, present, options)
}

export function setCanonicalCommunityChannelMember(queryClient: QueryClient, channelId: string, userId: string, relation: "access" | "notify", present: boolean, options?: { event?: boolean; proof?: CommunityFreshQueryProof }) {
  if (options?.proof) assertCommunityLiveSnapshotTokenCurrent(queryClient, options.proof.token, options.proof.signal)
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry?.runtime.lifecycle.get().active) return false
  const id = channelMembershipKey(channelId, userId, relation)
  const write = () => {
    if (!present) {
      if (relation === "access") void retireBotCaches(registry, [{ kind: "bot-channel", botId: userId, id: channelId }])
      deleteRows(registry, "channelMemberships", (row) => row.id === id, [id], [id])
      if (userId === registry.accountId && relation === "notify") retireCommunityNotificationScope(registry, channelId)
      return true
    }
    const previous = collectionRows(registry, "channelMemberships").find((row) => row.id === id)
    upsertRows(
      registry,
      "channelMemberships",
      [canonicalChannelMembershipRow(channelId, userId, relation, { ...previous, source: "explicit" })],
    )
    return true
  }
  if (options?.proof) return withCanonicalWriteContext(queryClient, { kind: "query", requestRevision: options.proof.token.canonicalRevision, profileSnapshot: options.proof.token.profileSnapshot }, () => isProtectedFromQueryWrite(registry, "channelMemberships", id) ? false : withCanonicalWriteContext(queryClient, { kind: "event" }, write))
  return options?.event
    ? withCanonicalWriteContext(queryClient, { kind: "event" }, write)
    : write()
}
