import type { Query, QueryClient } from "@tanstack/react-query"
import type { CommunityUserCardRead } from "@alook/shared"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { readCommunityCollectionRows } from "@/lib/community-db/write"
import {
  communityKeys, isBotNotificationSettingKey, isBotScopedKey, isBotTaskDetailKey, isChannelScopedKey,
  isProfileCardKey, isServerScopedKey, isSidebarFollowingBotsKey,
} from "@/lib/query-keys"
import type { AuxiliaryWindowScope } from "../auxiliary-window-contract"
import { clearTypingIndicator, clearTypingIndicatorForUser } from "../messages/typing"
import { isViewerOwnedBotProfile } from "../social/bot-ownership"
import { writeCommunityProfilePatches } from "../social/profile-seed"
import type { BotTask, BotTasksResponse } from "../models/bot-task"
import { cancelBotTaskDetailRefresh } from "../ws/bot-task-detail-refresh"
import { isBotDirectoryWindowKey } from "./bot-directory-window"

type BotMarkEntry = {
  serverId?: string | null; channelId?: string; parentChannelId?: string | null; m?: { id?: string }
}
type BotResourceData = {
  serverId?: string | null; servers?: Array<{ id: string; channels: Array<{ channelId: string }> }>
}
type CachedMember = {
  userId: string; isBot?: boolean; statusEmoji?: string | null; statusText?: string | null; addRestrictedReason?: string
}
type PagedMembersData = { pages?: Array<{ members?: CachedMember[] }> }
type ChannelMembersData = { serverId?: string | null; members?: CachedMember[] }
type BotFlaggedRow = { userId: string; isBot?: boolean; kind?: "human" | "bot" }
type CachedPermissionsData = {
  postingPolicy?: string; botDefaultPermission?: string
  overrides?: Array<BotFlaggedRow & { permission?: string }>
  readOnlyUserIds?: string[]; noAccessUserIds?: string[]
}
type SurfaceKind = "bans" | "permissions" | "posters"
type CachedTaskDetailPage = {
  task?: { messageId?: string; channelId?: string; serverId?: string | null; parentChannelId?: string | null }
  threadChannelId?: string | null; replyChannelId?: string | null
}
type ResourceRetirementScope = { kind: "server-resource" | "channel-resource"; id: string }
type VisibilityTransitionOptions = {
  userId: string; nextKind: "human" | "bot"; serverId?: string | null
  prevKind?: "human" | "bot"; preserveOwnGlobalBot?: boolean
}
export type BotCacheRetirementTarget =
  | readonly AuxiliaryWindowScope[] | { kind: "server"; serverId: string } | { kind: "channel"; channelId: string }

const resolveChannelServerId = (registry: CommunityDbRegistry, channelId: string) => {
  const channel = registry.collections.channels.get(channelId)
  return channel ? channel.serverId : registry.runtime.ws.get().channelAccessScopes.get(channelId)?.serverId
}
const resolveWindowServerId = (registry: CommunityDbRegistry, key: readonly unknown[], win?: ChannelMembersData) =>
  win?.serverId !== undefined ? win.serverId : resolveChannelServerId(registry, key[2] as string)
const isChannelMembersLikeKey = (key: readonly unknown[]) =>
  isChannelScopedKey(key, "members", true) || isChannelScopedKey(key, "addable-members", true)
const hasBotMemberFlag = (m: CachedMember) => m.isBot === true || Boolean(m.addRestrictedReason)
const maskMemberList = (list: CachedMember[] | undefined, userId: string) =>
  list?.map((m) => {
    if (m.userId !== userId) return m
    const { addRestrictedReason: _stripped, ...rest } = m
    return { ...rest, isBot: false, statusEmoji: undefined, statusText: undefined }
  })
const retireAuxiliaryScopes = (
  registry: CommunityDbRegistry, scopes: readonly AuxiliaryWindowScope[], label = "Directory cache retirement failed",
): Promise<void> =>
  scopes.length > 0
    ? registry.retireAuxiliaryDisk(scopes).catch((error: unknown) => console.error(label, error))
    : Promise.resolve()
const channelMemberScopes = (
  registry: CommunityDbRegistry, userId: string, onlyNullServer: boolean,
): AuxiliaryWindowScope[] =>
  readCommunityCollectionRows(registry, "channelMemberships")
    .filter((r) => r.userId === userId && (!onlyNullServer || resolveChannelServerId(registry, r.channelId) === null))
    .map((r) => ({ kind: "channel-member", channelId: r.channelId, userId: r.userId, relation: r.relation }))

function applyMemberQueryUpdate(
  qc: QueryClient, key: readonly unknown[], userId: string, mask: boolean, isServer: boolean,
): void {
  if (mask && isServer) {
    qc.setQueryData<PagedMembersData>(key, (prev) => prev && {
      ...prev, pages: prev.pages?.map((p) => ({ ...p, members: maskMemberList(p.members, userId) })),
    })
  } else if (mask) {
    qc.setQueryData<ChannelMembersData>(key, (prev) => prev && {
      ...prev, members: maskMemberList(prev.members, userId),
    })
  }
  void qc.invalidateQueries({ queryKey: key, exact: true }, { cancelRefetch: mask })
}

function scrubProfileCards(qc: QueryClient, queryKey: readonly unknown[], exact: boolean, maskActive = true): void {
  qc.removeQueries({ queryKey, exact, type: "inactive" })
  if (maskActive) {
    for (const query of qc.getQueryCache().findAll({ queryKey, exact })) {
      const card = query.state.data as CommunityUserCardRead | undefined
      if (card?.kind !== "bot" || card.ownedByViewer) continue
      const { id, name, discriminator, image, avatarVersion, bannerColor, mutualServers } = card
      qc.setQueryData<CommunityUserCardRead>(query.queryKey, {
        id, name, discriminator, image, avatarVersion, bannerColor, mutualServers,
        aboutMe: "", statusEmoji: null, statusText: null, kind: "human",
      })
    }
  }
  void qc.invalidateQueries({ queryKey, exact, refetchType: "active" }, { cancelRefetch: true })
}

function pruneBotMarksQuery(qc: QueryClient, query: Query, shouldRemove: (mark: BotMarkEntry) => boolean): void {
  const data = query.state.data as { marked?: BotMarkEntry[] } | undefined
  const hadMatch = data?.marked?.some(shouldRemove) === true
  if (hadMatch && data?.marked) {
    qc.setQueryData(query.queryKey, { ...data, marked: data.marked.filter((m) => !shouldRemove(m)) })
  }
  if (hadMatch || query.state.fetchStatus === "fetching") {
    void qc.invalidateQueries({ queryKey: query.queryKey, exact: true, refetchType: "active" })
  }
}

export function pruneBotMarksQueries(qc: QueryClient, shouldRemove: (mark: BotMarkEntry) => boolean): void {
  for (const query of qc.getQueryCache().getAll()) {
    if (isBotScopedKey(query.queryKey, "marks")) pruneBotMarksQuery(qc, query, shouldRemove)
  }
}

export function resolveSidebarFollowingBotKeys(qc: QueryClient, serverId: string | null | undefined) {
  if (serverId) return [communityKeys.serverFollowingBots(serverId)]
  if (serverId === null) return [communityKeys.dmFollowingBots()]
  return qc.getQueryCache().getAll().map((q) => q.queryKey).filter(isSidebarFollowingBotsKey)
}

export function pruneSidebarFollowingBots(
  qc: QueryClient, target: { serverId?: string | null; channelIds?: Iterable<string>; botId?: string },
): void {
  const channelSet = target.channelIds ? new Set(target.channelIds) : null
  for (const key of resolveSidebarFollowingBotKeys(qc, target.serverId)) {
    const data = qc.getQueryData<{ channels?: Record<string, Array<{ id: string }>> }>(key)
    if (!data?.channels) continue
    let changed = false
    const next: Record<string, Array<{ id: string }>> = {}
    for (const [channelId, list] of Object.entries(data.channels)) {
      if (channelSet && !channelSet.has(channelId)) next[channelId] = list
      else if (!target.botId) changed = true
      else {
        const kept = list.filter((bot) => bot.id !== target.botId)
        if (kept.length !== list.length) changed = true
        if (kept.length > 0) next[channelId] = kept
      }
    }
    if (changed) qc.setQueryData(key, { channels: next })
  }
}

export function pruneBotTasksForRemovedBots(qc: QueryClient, removedBotIds: readonly string[]): boolean {
  if (!removedBotIds.length) return false
  const removed = new Set(removedBotIds)
  let changed = false
  qc.setQueryData<BotTasksResponse>(communityKeys.botTasks(), (prev) => {
    if (!prev?.tasks?.length) return prev
    const tasks = prev.tasks.flatMap((task) => {
      const participants = task.participants.filter((p) => !removed.has(p.botId))
      if (participants.length === task.participants.length) return [task]
      changed = true
      return participants.length > 0 ? [{ ...task, participants }] : []
    })
    return changed ? { ...prev, tasks } : prev
  })
  return changed
}

function pruneBotTasks(
  qc: QueryClient,
  matchesTask: (task: Partial<Pick<BotTask, "messageId" | "channelId" | "serverId" | "parentChannelId">>) => boolean,
  matchesThread?: (page: CachedTaskDetailPage) => boolean,
): void {
  const key = communityKeys.botTasks()
  const removed = new Set<string>()
  const query = qc.getQueryCache().find({ queryKey: key, exact: true })
  const data = query?.state.data as BotTasksResponse | undefined
  if (data?.tasks?.length) {
    const kept = data.tasks.filter((t) => (matchesTask(t) ? (removed.add(t.messageId), false) : true))
    if (removed.size > 0) qc.setQueryData<BotTasksResponse>(key, { ...data, tasks: kept })
  }
  if (removed.size > 0 || query?.state.fetchStatus === "fetching") {
    void qc.invalidateQueries({ queryKey: key, exact: true, refetchType: "active" }, { cancelRefetch: true })
  }
  for (const q of qc.getQueryCache().findAll({ queryKey: key })) {
    if (!isBotTaskDetailKey(q.queryKey)) continue
    const id = q.queryKey[2]
    const pages = (q.state.data as { pages?: readonly CachedTaskDetailPage[] } | undefined)?.pages
    if (removed.has(id) || matchesTask({ messageId: id }) || pages?.some((p) => p.task && matchesTask(p.task))) {
      cancelBotTaskDetailRefresh(qc, id)
      void q.cancel({ revert: false })
      qc.removeQueries({ queryKey: q.queryKey, exact: true })
    } else if (matchesThread && pages?.some(matchesThread)) {
      void qc.invalidateQueries({ queryKey: q.queryKey, exact: true, refetchType: "active" }, { cancelRefetch: true })
    }
  }
}

export const pruneBotTasksForMessage = (qc: QueryClient, messageId: string): void =>
  pruneBotTasks(qc, (task) => task.messageId === messageId)

function pruneBotTasksForScope(registry: CommunityDbRegistry, scopes: readonly ResourceRetirementScope[]): void {
  pruneBotTasks(
    registry.queryClient,
    (t) => scopes.some((s) => s.kind === "server-resource"
      ? t.serverId === s.id || (t.channelId !== undefined && resolveChannelServerId(registry, t.channelId) === s.id)
      : t.channelId === s.id || t.parentChannelId === s.id
        || (t.channelId !== undefined && registry.collections.channels.get(t.channelId)?.parentChannelId === s.id)),
    (p) => scopes.some((s) => (
      s.kind === "channel-resource" && (p.threadChannelId === s.id || p.replyChannelId === s.id)
    )),
  )
}

function matchesBotResourceQuery(query: Query, kind: "server" | "channel", id: string): boolean {
  const key = query.queryKey
  const data = query.state.data as BotResourceData | undefined
  if (isBotNotificationSettingKey(key)) {
    return kind === "channel"
      ? key[4] === "channel" && key[5] === id
      : (key[4] === "server" && key[5] === id)
        || (key[4] === "channel" && (data?.serverId === undefined || data.serverId === id))
  }
  return isBotScopedKey(key, "memberships") && data?.servers?.some((s) => (
    kind === "server" ? s.id === id : s.channels.some((c) => c.channelId === id)
  )) === true
}

function matchesRetirementScope(query: Query, scope: AuxiliaryWindowScope): boolean {
  const key = query.queryKey
  if (scope.kind === "bot" && isBotScopedKey(key, "wake-triggers")) return key[2] === scope.id
  if (!isBotDirectoryWindowKey(key)) return false
  if (isServerScopedKey(key, "admin-channels")) {
    if (scope.kind === "server-admin" || scope.kind === "server-resource") return key[2] === scope.id
    const channels = (query.state.data as { channels?: Array<{ id: string }> } | undefined)?.channels
    return scope.kind === "channel-resource" && channels?.some((c) => c.id === scope.id) === true
  }
  const botId = key[2] as string
  if (scope.kind === "bot") return botId === scope.id
  if (scope.kind === "bot-memberships") return botId === scope.id && isBotScopedKey(key, "memberships")
  if (scope.kind === "server-resource" || scope.kind === "channel-resource") {
    return matchesBotResourceQuery(query, scope.kind === "server-resource" ? "server" : "channel", scope.id)
  }
  return (scope.kind === "bot-server" || scope.kind === "bot-channel")
    && isBotNotificationSettingKey(key) && botId === scope.botId
    && matchesBotResourceQuery(query, scope.kind === "bot-server" ? "server" : "channel", scope.id)
}

function expandResourceRetirement(
  allQueries: readonly Query[],
  target: { kind: "server"; serverId: string } | { kind: "channel"; channelId: string },
): AuxiliaryWindowScope[] {
  const id = target.kind === "server" ? target.serverId : target.channelId
  const botIds = new Set<string>()
  for (const query of allQueries) {
    if (!isBotDirectoryWindowKey(query.queryKey) || query.queryKey[1] !== "bot") continue
    if (matchesBotResourceQuery(query, target.kind, id)) botIds.add(query.queryKey[2] as string)
    else if (isBotScopedKey(query.queryKey, "memberships") && query.state.fetchStatus === "fetching") {
      void query.cancel({ revert: true })
    }
  }
  const botScopeKind = target.kind === "server" ? "bot-server" : "bot-channel"
  return [
    target.kind === "server" ? { kind: "server-resource", id } : { kind: "channel-resource", id },
    ...[...botIds].map((botId) => ({ kind: botScopeKind, botId, id } as AuxiliaryWindowScope)),
  ]
}

export function retireBotCaches(
  registry: CommunityDbRegistry, target: BotCacheRetirementTarget, keepQuery?: Query,
): Promise<void> {
  if (!registry.runtime.lifecycle.get().active) return Promise.resolve()
  const allQueries = registry.queryClient.getQueryCache().getAll()
  const requested = "kind" in target ? expandResourceRetirement(allQueries, target) : target
  if (!requested.length) return Promise.resolve()
  const scopes = [
    ...requested,
    ...requested.flatMap((s): AuxiliaryWindowScope[] => (
      s.kind === "bot-server" || s.kind === "bot-channel" ? [{ kind: "bot-memberships", id: s.botId }] : []
    )),
  ]
  const resourceScopes = scopes.filter(
    (s): s is ResourceRetirementScope => s.kind === "server-resource" || s.kind === "channel-resource",
  )
  if (resourceScopes.length > 0) pruneBotTasksForScope(registry, resourceScopes)
  const hasChannelResource = requested.some((s) => s.kind === "channel-resource")
  for (const query of allQueries) {
    const matched = scopes.some((s) => matchesRetirementScope(query, s))
    if (
      isServerScopedKey(query.queryKey, "admin-channels") && query.state.fetchStatus === "fetching"
      && hasChannelResource && !matched
    ) void query.cancel({ revert: true })
    if (isBotScopedKey(query.queryKey, "marks")) {
      const botDeleted = scopes.some((s) => s.kind === "bot" && s.id === query.queryKey[2])
      if (!botDeleted && resourceScopes.length > 0) {
        pruneBotMarksQuery(registry.queryClient, query, (mark) => resourceScopes.some((s) => (
          s.kind === "server-resource"
            ? mark.serverId === s.id
            : mark.channelId === s.id || mark.parentChannelId === s.id
        )))
        continue
      }
    }
    if (!matched) continue
    if (query === keepQuery) query.setState({ data: undefined, dataUpdatedAt: 0 })
    else {
      void query.cancel({ revert: false })
      query.setState({
        data: undefined, dataUpdatedAt: 0, status: "error", fetchStatus: "idle", isInvalidated: false,
        error: new DOMException("Retired directory scope", "AbortError"),
      })
    }
  }
  return retireAuxiliaryScopes(registry, scopes, "Bot cache retirement failed")
}

const scrubFlagged = <T extends BotFlaggedRow>(rows: T[] | undefined, userId: string): T[] | null =>
  rows?.some((r) => r.userId === userId && (r.isBot === true || r.kind === "bot"))
    ? rows.map((r) => (r.userId !== userId ? r : {
        ...r, ...(r.isBot !== undefined && { isBot: false }), ...(r.kind !== undefined && { kind: "human" as const }),
      }))
    : null

function scrubSurfaceData(kind: SurfaceKind, data: unknown, userId: string): unknown {
  if (kind !== "permissions") {
    const prev = data as { bans?: BotFlaggedRow[]; posters?: BotFlaggedRow[] } | undefined
    const scrubbed = scrubFlagged(prev?.[kind], userId)
    return scrubbed ? { ...prev, [kind]: scrubbed } : null
  }
  const prev = data as CachedPermissionsData | undefined
  if (!prev) return null
  const override = prev.overrides?.find((o) => o.userId === userId)
  const overrides = override?.kind === "bot" ? scrubFlagged(prev.overrides, userId) : null
  const dropId = (cond: boolean, ids?: string[]) =>
    cond && ids?.includes(userId) ? ids.filter((id) => id !== userId) : null
  const readOnlyUserIds = dropId(
    !override && prev.postingPolicy !== "admins_only" && prev.botDefaultPermission === "read", prev.readOnlyUserIds,
  )
  const noAccessUserIds = dropId(!override && prev.botDefaultPermission === "none", prev.noAccessUserIds)
  if (!overrides && !readOnlyUserIds && !noAccessUserIds) return null
  return {
    ...prev, ...(overrides && { overrides }),
    ...(readOnlyUserIds && { readOnlyUserIds }), ...(noAccessUserIds && { noAccessUserIds }),
  }
}

export function applyBotVisibilityTransition(
  registry: CommunityDbRegistry,
  { userId, nextKind, serverId, prevKind, preserveOwnGlobalBot = false }: VisibilityTransitionOptions,
): void {
  const qc = registry.queryClient
  const isDirectOnly = serverId === null
  const scopedServerId = isDirectOnly ? undefined : serverId
  const maskToHuman = nextKind !== "bot"
  const scrubFullHide = nextKind === "human" && !preserveOwnGlobalBot
  const kindFlipped = prevKind !== undefined && prevKind !== nextKind
  const matchesTarget = (list?: CachedMember[]) => list?.some((m) => (
    m.userId === userId && (maskToHuman ? (!isDirectOnly || hasBotMemberFlag(m)) : m.isBot !== true)
  )) ?? false
  const hasBotIn = (list?: CachedMember[]) => list?.some((m) => m.userId === userId && hasBotMemberFlag(m)) ?? false
  const memberMatches: Array<{ key: readonly unknown[]; isServer: boolean }> = []
  const surfaceEntries: Array<{ key: readonly unknown[]; scrubbed: unknown }> = []
  let hasBotState = false
  let hasMaskedCard = false
  for (const { queryKey: key, state: { data } } of qc.getQueryCache().findAll({ queryKey: communityKeys.all })) {
    if (!isDirectOnly && isServerScopedKey(key, "members", { serverId: scopedServerId, allowExtra: true })) {
      const pages = (data as PagedMembersData | undefined)?.pages
      if (pages?.some((p) => hasBotIn(p.members))) hasBotState = true
      if (pages?.some((p) => matchesTarget(p.members))) memberMatches.push({ key, isServer: true })
    } else if (isChannelMembersLikeKey(key)) {
      const win = data as ChannelMembersData | undefined
      if (serverId !== undefined && resolveWindowServerId(registry, key, win) !== serverId) continue
      if (hasBotIn(win?.members)) hasBotState = true
      if (win?.members && matchesTarget(win.members)) memberMatches.push({ key, isServer: false })
    } else if (!isDirectOnly && isProfileCardKey(key, userId)) {
      const cardKind = (data as CommunityUserCardRead | undefined)?.kind
      if (cardKind === "bot") hasBotState = true
      else if (cardKind === "human") hasMaskedCard = true
    } else if (!isDirectOnly) {
      const surfaceKind: SurfaceKind | null = isServerScopedKey(key, "bans", { serverId: scopedServerId })
        ? "bans"
        : (isChannelScopedKey(key, "permissions") || isChannelScopedKey(key, "posters"))
          && (scopedServerId === undefined || resolveChannelServerId(registry, key[2]) === scopedServerId)
          ? (key[3] === "permissions" ? "permissions" : "posters")
          : null
      if (surfaceKind) {
        const scrubbed = scrubFullHide ? scrubSurfaceData(surfaceKind, data, userId) : null
        if (scrubbed !== null) hasBotState = true
        surfaceEntries.push({ key, scrubbed })
      }
    }
  }
  if (
    scrubFullHide && serverId === undefined && !kindFlipped && !hasBotState
    && ![...registry.runtime.ui.get().typingByScope.values()].some((users) => users.has(userId))
  ) {
    if (prevKind === undefined) void retireAuxiliaryScopes(registry, [{ kind: "user-visibility", id: userId }])
    return
  }
  for (const { key, isServer } of memberMatches) applyMemberQueryUpdate(qc, key, userId, maskToHuman, isServer)
  for (const { key, scrubbed } of surfaceEntries) {
    if (scrubFullHide) {
      qc.removeQueries({ queryKey: key, exact: true, type: "inactive" })
      if (scrubbed !== null) qc.setQueryData(key, (prev) => (prev === undefined ? undefined : scrubbed))
    }
    void qc.invalidateQueries(
      { queryKey: key, exact: true, ...(scrubFullHide ? { refetchType: "active" as const } : {}) },
      { cancelRefetch: scrubFullHide },
    )
  }
  if (maskToHuman) {
    const retired: AuxiliaryWindowScope[] = isDirectOnly
      ? []
      : readCommunityCollectionRows(registry, "serverMemberships")
        .filter((r) => r.userId === userId && (scopedServerId === undefined || r.serverId === scopedServerId))
        .map((r) => ({ kind: "server-member", serverId: r.serverId, memberId: r.memberId }))
    if (scrubFullHide) retired.push({ kind: "user-visibility", id: userId })
    if (scopedServerId === undefined) retired.push(...channelMemberScopes(registry, userId, isDirectOnly))
    void retireAuxiliaryScopes(registry, retired)
  }
  if (!scrubFullHide) {
    if (preserveOwnGlobalBot || kindFlipped || memberMatches.length > 0 || hasMaskedCard) {
      void qc.invalidateQueries({ queryKey: communityKeys.profile(userId) }, { cancelRefetch: false })
    }
    return
  }
  if (isDirectOnly) {
    if (!downgradeBotsWithoutVisibleSource(registry, [userId]).includes(userId)) {
      scrubProfileCards(qc, communityKeys.profile(userId), true, false)
    }
    return
  }
  if (scopedServerId === undefined) clearTypingIndicatorForUser(qc, userId)
  else {
    for (const [scopeKey, users] of [...registry.runtime.ui.get().typingByScope]) {
      if (
        users.has(userId) && scopeKey.startsWith("ch:")
        && resolveChannelServerId(registry, scopeKey.slice(3)) === scopedServerId
      ) clearTypingIndicator(qc, scopeKey, userId)
    }
  }
  const profileKey = scopedServerId !== undefined
    ? communityKeys.profile(userId, scopedServerId) : communityKeys.profile(userId)
  scrubProfileCards(qc, profileKey, scopedServerId !== undefined)
}

export function hasVisibleBotServerCache(registry: CommunityDbRegistry, userId: string): boolean {
  const memberships = readCommunityCollectionRows(registry, "serverMemberships")
  const servers = new Set(memberships.filter((r) => r.userId === userId).map((r) => r.serverId))
  if (servers.size === 0) return false
  return registry.queryClient.getQueryCache().findAll({ queryKey: communityKeys.all }).some(({ queryKey: k, state }) =>
    isServerScopedKey(k, "members", { allowExtra: true }) && typeof k[2] === "string" && servers.has(k[2])
    && (state.data as PagedMembersData | undefined)?.pages?.some(
      (p) => p.members?.some((m) => m.userId === userId && m.isBot === true),
    ) === true)
}

export function downgradeBotsWithoutVisibleSource(
  registry: CommunityDbRegistry, candidateUserIds?: Iterable<string>,
): string[] {
  const friendships = readCommunityCollectionRows(registry, "friendships")
  const blockedIds = new Set(friendships.filter((r) => r.kind === "blocked").map((r) => r.userId))
  const acceptedIds = new Set(
    friendships.filter((r) => r.kind === "accepted" && !blockedIds.has(r.userId)).map((r) => r.userId),
  )
  const wsState = registry.runtime.ws.get()
  const rawIds = candidateUserIds ?? [
    ...readCommunityCollectionRows(registry, "profiles").filter((p) => p.kind === "bot").map((p) => p.id),
    ...[...wsState.botActivityById].filter(([, a]) => Boolean(a)).map(([id]) => id),
  ]
  const downgraded = [...new Set(rawIds)].filter((userId) => {
    if (!userId || userId === registry.accountId || acceptedIds.has(userId) || wsState.botRuntimeById.has(userId)) {
      return false
    }
    const profile = registry.collections.profiles.get(userId)
    return (profile?.kind === "bot" || Boolean(wsState.botActivityById.get(userId)))
      && !isViewerOwnedBotProfile(profile, registry.accountId) && !hasVisibleBotServerCache(registry, userId)
  })
  if (downgraded.length === 0) return downgraded
  registry.runtime.ws.actions.applyBotActivitySnapshot(downgraded, [])
  const patches = downgraded
    .filter((id) => registry.collections.profiles.get(id)?.kind === "bot")
    .map((id) => ({ id, identityAbout: { kind: "human" as const } }))
  void writeCommunityProfilePatches(patches, registry)
  for (const userId of downgraded) scrubProfileCards(registry.queryClient, communityKeys.profile(userId), true)
  return downgraded
}

export function reconcileNonServerFriendBotVisibility(
  registry: CommunityDbRegistry, userId: string, mode: "hide" | "restore",
): void {
  if (!userId || userId === registry.accountId) return
  if (mode === "hide" && isViewerOwnedBotProfile(registry.collections.profiles.get(userId), registry.accountId)) return
  applyBotVisibilityTransition(registry, {
    userId, nextKind: mode === "hide" ? "human" : "bot", serverId: null,
    ...(mode === "restore" ? { prevKind: "human" as const } : {}),
  })
}
