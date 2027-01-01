import { messageWindowIdentity, readPersistedMessageWindow, persistedMessageWindowComplete, boundPersistedMessageWindow, buildMessageWindowRowIndex, messageWindowMessageIds, messageWindowDependencies, type PersistedMessageWindow } from "@/lib/community/messages/message-window-persistence"
import { isChannelRefPointersKey, readChannelRefPointers, scrubChannelRefPointers } from "@/lib/community/messages/channel-ref-pointers"
import { isServerDirectoryWindowKey, readServerDirectoryWindow, serverDirectoryWindowComplete, type ServerDirectoryWindow } from "@/lib/community/channels/server-directory-window"
import { CommunitySelfProfileReadSchema } from "@alook/shared/community-profile-reads"
import { communityMessageProfileIds } from "@alook/shared/community-resources"
import { forumSidebarWindowComplete, isForumSidebarWindowKey, readForumSidebarWindowResult } from "@/lib/community/forum-sidebar-window"
import { clearLegacyChatCaches, getLegacyChatCacheSizeBytes } from "@/lib/legacy-chat-persistence"
import { clearPublicWorkerCaches, getPublicWorkerCacheSizeBytes } from "@/lib/service-worker/public-cache-storage"
import type { PersistedClient, Persister } from "@tanstack/react-query-persist-client"
import { recordClientErrorBreadcrumb } from "@/lib/client-errors"
import { promisifyRequest } from "idb-keyval"
import { isCommunityListResourceKey, persistentCommunityListResource } from "@/lib/community/list-persistence"
import { isPageListQueryKey, pageListMessageIds, pageListWindowComplete, readPageListWindow } from "@/lib/community/page-list-persistence"
import { directoryWindowChannelMembershipIds, directoryWindowComplete, directoryWindowProfileIds, directoryWindowRetiredKeys, directoryWindowScopeKeys, directoryWindowServerMembershipIds, isDirectoryWindowKey, MAX_PERSISTED_DIRECTORY_WINDOWS, projectDirectoryWindow, readDirectoryWindow, type DirectoryWindow } from "@/lib/community/directory-window-persistence"
import { botDirectoryWindowComplete, botDirectoryWindowRetiredKeys, botDirectoryWindowScopeKeys, isBotDirectoryWindowKey, readBotDirectoryWindow, type BotDirectoryWindow } from "@/lib/community/bots/bot-directory-window"
import { AUXILIARY_READ_EPOCH_KEY, auxiliaryWindowScopeKey, type AuxiliaryReadReference, type AuxiliaryWindowScope } from "@/lib/community/auxiliary-window-contract"
import { displayWindowComplete, displayWindowIdentity, displayWindowRetiredKeys, displayWindowScopeKeys, readDisplayWindow, type DisplayDomain, type DisplayWindow } from "@/lib/community/navigation/display-window-persistence"
import {
  communityCollectionSchemas,
  type CommunityCollectionName,
  type CommunityCollectionRows,
} from "@/lib/community-db/schema"

import {
  PERSIST_VERSION, PERSIST_BUSTER,
  DEVICE_EPOCH_KEY, LAST_ACCOUNT_KEY, scopeEpochKey, blobKeyFor,
  readPersistedAccountClaim, communityScopeEpoch,
  channelFenceKey, isPersistedChannelFences as isChannelFences, type PersistedChannelFence as ChannelDiskFence,
  type AccountIdentityRecord, type PersistedAccountIdentity,
} from "./persisted-account-identity"
import {
  beginColdIdentityHandoff,
  CACHE_INVALIDATION_STORAGE_KEY,
  cacheInvalidation,
  changedChannelFences,
  clearAccountRows,
  createAccountIdbPersisterCore,
  decodeDiskSnapshot,
  invalidateColdIdentityHandoff,
  isMessageOutboxCacheKey,
  publishCacheInvalidation,
  readEligibility,
  rememberColdIdentityHandoff,
  withEligiblePersister,
} from "./persisted-account-store"
import { cacheTransaction, IDB_RESTORE_TIMEOUT_MS, IDB_RETIRE_TIMEOUT_MS, withIdbTimeout } from "./query-cache-store"
import { clearVideoPreviewChannels, invalidateVideoMemoryDimensionsCache, isVideoPreviewCacheKey, videoPreviewSizeBytes } from "./community/media/video-preview-cache"
import {
  clearHtmlPreviewHeightChannels,
  htmlPreviewHeightSizeBytes,
  invalidateHtmlPreviewHeightMemoryCache,
  isHtmlPreviewHeightCacheKey,
} from "./community/media/html-preview-height-cache"
import {
  clearHtmlPreviewSourceChannels,
  htmlPreviewSourceSizeBytes,
  invalidateHtmlPreviewSourceMemoryCache,
  isHtmlPreviewSourceCacheKey,
} from "./community/media/html-preview-source-cache"
import { notifyAccountStorageReset } from "./account-storage-reset"
import {
  clearGenUiSourceChannels,
  genUiSourceSizeBytes,
  invalidateGenUiSourceMemoryCache,
  isGenUiSourceCacheKey,
} from "./community/media/genui-source-cache"
import {
  clearMessageOutboxChannels,
  messageOutboxSizeBytes,
} from "./community/messages/outbox-persistence"
import { PERSIST_MAX_AGE_MS } from "./query-client"
import { DEHYDRATE_COALESCE_MS } from "./coalesced-query-persist"
export { PERSIST_VERSION, PERSIST_BUSTER, PERSIST_CACHE_PREFIX, PERSIST_ACCOUNT_PREFIX, type PersistedAccountIdentity } from "./persisted-account-identity"
export { CACHE_INVALIDATION_STORAGE_KEY, cacheInvalidation, PERSIST_MAX_AGE_MS }

export const PERSIST_THROTTLE_MS = 2_500

export const MAX_PERSISTED_MESSAGE_SCOPES = 20
export const MAX_PERSISTED_MESSAGES_PER_SCOPE = 50
export const MAX_PERSISTED_UNREFERENCED_PROFILES = 64
const MAX_PERSISTED_ATTENTION_ITEMS = 200

const validatedCollectionRows = new WeakMap<
  object,
  Map<CommunityCollectionName, { ok: true; value: unknown } | { ok: false }>
>()

function parsePersistedCommunityCollection(
  collectionName: CommunityCollectionName,
  raw: unknown,
): unknown[] | undefined {
  const schema = communityCollectionSchemas[collectionName]
  if (!schema) return undefined
  if (Array.isArray(raw)) {
    const validated: unknown[] = new Array(raw.length)
    for (let i = 0; i < raw.length; i += 1) {
      const item = raw[i]
      if (item !== null && typeof item === "object") {
        let rowCache = validatedCollectionRows.get(item)
        let entry = rowCache?.get(collectionName)
        if (!entry) {
          const parsed = schema.safeParse(item)
          entry = parsed.success ? { ok: true, value: parsed.data } : { ok: false }
          if (!rowCache) {
            rowCache = new Map()
            validatedCollectionRows.set(item, rowCache)
          }
          rowCache.set(collectionName, entry)
        }
        if (!entry.ok) return undefined
        validated[i] = entry.value
      } else {
        const parsed = schema.safeParse(item)
        if (!parsed.success) return undefined
        validated[i] = parsed.data
      }
    }
    return validated
  }
  const parsed = schema.array().safeParse(raw)
  return parsed.success ? parsed.data : undefined
}

function isCommunityDbCollectionKey(queryKey: readonly unknown[]): boolean {
  return (
    queryKey[0] === "community"
    && queryKey[1] === "db"
    && queryKey.length === 4
    && typeof queryKey[2] === "string"
    && typeof queryKey[3] === "string"
  )
}

export function shouldPersistQueryKey(queryKey: readonly unknown[]): boolean {
  return displayWindowIdentity(queryKey)?.domain === "community" || isCommunityDbCollectionKey(queryKey) || isCommunityListResourceKey(queryKey) || isPageListQueryKey(queryKey) || isDirectoryWindowKey(queryKey) || isBotDirectoryWindowKey(queryKey) || isForumSidebarWindowKey(queryKey) || isServerDirectoryWindowKey(queryKey) || isChannelRefPointersKey(queryKey) || messageWindowIdentity(queryKey) !== undefined
}

const validatedPersistQueryData = new WeakMap<
  object,
  { queryKey: readonly unknown[]; ok: boolean; byKey?: Map<string, boolean> }
>()

function computeShouldPersistQuery(
  queryKey: readonly unknown[],
  data: unknown,
): boolean {
  if (messageWindowIdentity(queryKey) !== undefined) {
    return readPersistedMessageWindow(queryKey, data, 0) !== undefined
  }
  if (isCommunityListResourceKey(queryKey)) {
    return persistentCommunityListResource(queryKey, data) !== undefined
  }
  if (isPageListQueryKey(queryKey)) {
    return readPageListWindow(queryKey, data) !== undefined
  }
  if (isDirectoryWindowKey(queryKey)) {
    return readDirectoryWindow(queryKey, data) !== undefined
  }
  if (isBotDirectoryWindowKey(queryKey)) {
    return readBotDirectoryWindow(queryKey, data) !== undefined
  }
  if (displayWindowIdentity(queryKey)?.domain === "community") {
    return readDisplayWindow(queryKey, data)?.domain === "community"
  }
  if (isServerDirectoryWindowKey(queryKey)) {
    return readServerDirectoryWindow(data)?.serverId === queryKey[2]
  }
  if (isChannelRefPointersKey(queryKey)) {
    return readChannelRefPointers(data) !== undefined
  }
  if (isForumSidebarWindowKey(queryKey)) {
    return readForumSidebarWindowResult(data)?.window.serverId === queryKey[2]
  }
  return false
}

export function shouldPersistQuery(
  queryKey: readonly unknown[],
  data: unknown,
): boolean {
  if (isCommunityDbCollectionKey(queryKey)) return true
  if (!shouldPersistQueryKey(queryKey)) return false
  if (data === null || typeof data !== "object") {
    return computeShouldPersistQuery(queryKey, data)
  }
  const cached = validatedPersistQueryData.get(data)
  if (cached) {
    if (cached.queryKey === queryKey) return cached.ok
    const serialized = JSON.stringify(queryKey)
    const hit = cached.byKey?.get(serialized)
    if (hit !== undefined) return hit
    const ok = computeShouldPersistQuery(queryKey, data)
    if (!cached.byKey) {
      cached.byKey = new Map([[JSON.stringify(cached.queryKey), cached.ok]])
    }
    cached.byKey.set(serialized, ok)
    return ok
  }
  const ok = computeShouldPersistQuery(queryKey, data)
  validatedPersistQueryData.set(data, { queryKey, ok })
  return ok
}

export function shouldDehydrateCommunityQuery(query: { queryKey: readonly unknown[]; state: { status: string; data: unknown } }) {
  return (query.state.status === "success" || displayWindowIdentity(query.queryKey)?.domain === "community" || isForumSidebarWindowKey(query.queryKey) || isPageListQueryKey(query.queryKey) || isDirectoryWindowKey(query.queryKey) || isBotDirectoryWindowKey(query.queryKey) || isChannelRefPointersKey(query.queryKey) || messageWindowIdentity(query.queryKey) !== undefined)
    && shouldPersistQuery(query.queryKey, query.state.data)
}

export function shouldDehydrateApplicationQuery(query: { queryKey: readonly unknown[]; state: { data: unknown } }) {
  return readDisplayWindow(query.queryKey, query.state.data)?.domain === "application"
}

type PersistedQuery = PersistedClient["clientState"]["queries"][number]
function displayQuery(query: PersistedQuery, window: DisplayWindow): PersistedQuery {
  return { ...query, state: { ...query.state, data: window.data, status: "success", error: null, errorUpdatedAt: 0,
    errorUpdateCount: 0, isInvalidated: true, fetchFailureCount: 0, fetchFailureReason: null, fetchStatus: "idle", fetchMeta: null } }
}

function currentDisplayTime(query: PersistedQuery) {
  return Number.isFinite(query.state.dataUpdatedAt) && query.state.dataUpdatedAt > 0 && Date.now() - query.state.dataUpdatedAt <= PERSIST_MAX_AGE_MS
}

function scrubApplicationClient(client: PersistedClient, userId: string | null) {
  const queries = client.clientState.queries.slice().sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)
    .flatMap(query => {
      const window = readDisplayWindow(query.queryKey, query.state.data)
      return window && currentDisplayTime(query) && displayWindowComplete(window, {}, userId, "application") ? [displayQuery(query, window)] : []
    }).slice(0, MAX_PERSISTED_DIRECTORY_WINDOWS)
  return { ...client, clientState: { queries, mutations: [] } }
}

export type CommunityRestoredCollections = Partial<{
  [N in CommunityCollectionName]: { rows: CommunityCollectionRows[N][]; updatedAt: number }
}> & { messageWindows?: PersistedMessageWindow[] }

export function readCommunityRestoredCollections(snapshot: PersistedClient | undefined, userId: string | null): CommunityRestoredCollections {
  const collections: CommunityRestoredCollections = {}
  if (!userId || !snapshot) return collections
  for (const query of snapshot.clientState.queries) {
    if (!isCommunityDbCollectionKey(query.queryKey) || query.queryKey[2] !== userId) continue
    const name = query.queryKey[3] as CommunityCollectionName
    const parsed = parsePersistedCommunityCollection(name, query.state.data)
    if (!parsed) continue
    Object.assign(collections, { [name]: { rows: parsed, updatedAt: query.state.dataUpdatedAt } })
  }
  const rows = { channels: collections.channels?.rows, servers: collections.servers?.rows,
    channelMemberships: collections.channelMemberships?.rows, messages: collections.messages?.rows, profiles: collections.profiles?.rows }
  const rowIndex = buildMessageWindowRowIndex(rows, userId)
  const windows = snapshot.clientState.queries.flatMap(query => {
    if (query.state.status !== "success" && !query.state.dataUpdatedAt) return []
    const window = readPersistedMessageWindow(query.queryKey, query.state.data, query.state.dataUpdatedAt)
    return window && persistedMessageWindowComplete(window, rows, userId, undefined, rowIndex) ? [window] : []
  })
  if (windows.length) collections.messageWindows = windows
  return collections
}

export function createCommunityRestorePersister(original: Persister, userId: string | null) {
  let collections: CommunityRestoredCollections = {}
  const takeCollections = () => {
    const input = collections
    collections = {}
    return input
  }
  const persister: Persister = {
    persistClient: (client) => original.persistClient(client),
    restoreClient: async () => {
      collections = {}
      const restored = await original.restoreClient()
      collections = readCommunityRestoredCollections(restored, userId)
      return restored && { ...restored, clientState: {
        ...restored.clientState,
        queries: restored.clientState.queries.filter((query) => !isCommunityDbCollectionKey(query.queryKey) && !messageWindowIdentity(query.queryKey)),
      } }
    },
    removeClient: () => { collections = {}; return original.removeClient() },
  }
  return { persister, takeCollections }
}

function scrubDehydratedClient(
  client: PersistedClient,
  userId: string | null,
  retired: ReadonlyMap<string, ChannelDiskFence> = new Map(),
  previous?: { snapshot: PersistedClient; changed: ReadonlySet<string> },
  domain: DisplayDomain = "community",
): PersistedClient {
  if (domain === "application") return scrubApplicationClient(client, userId)
  const queries: typeof client.clientState.queries = []
  const canonical = new Map<CommunityCollectionName, unknown[]>()
  for (const q of client.clientState.queries) {
    if (userId) {
      const data = persistentCommunityListResource(q.queryKey, q.state.data)
      if (data) queries.push({ ...q, state: { ...q.state, data } })
    }
    if (isCommunityDbCollectionKey(q.queryKey)) {
      if (!userId || q.queryKey[2] !== userId) continue
      const collectionName = q.queryKey[3] as CommunityCollectionName
      const parsed = parsePersistedCommunityCollection(collectionName, q.state.data)
      if (!parsed) continue
      canonical.set(collectionName, parsed)
      continue
    }
  }

  const rows = <N extends CommunityCollectionName>(name: N) => (canonical.get(name) ?? []) as CommunityCollectionRows[N][]
  const retainedServerIds = new Set(rows("servers").map((row) => row.id))
  const channels = rows("channels").flatMap((row) => {
    const fence = retired.get(row.id)
    if (!fence) return [row]
    return row.type === "dm" && !fence.deleted
      ? [{ ...row, preview: "" }]
      : []
  })
  const attentionScopes = rows("attentionScopes").filter((row) => !retired.has(row.channelId))
  const attentionCandidates = rows("attentionItems").filter((row) => !Boolean(row.scopeId && retired.has(row.scopeId) || row.childChannelId && retired.has(row.childChannelId) || row.readTarget && retired.has(row.readTarget.channelId)))
  const retainedAttentionItems = [
    ...attentionCandidates.filter((item) => item.kind !== "friend_request")
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)).slice(0, MAX_PERSISTED_ATTENTION_ITEMS),
    ...attentionCandidates.filter((item) => item.kind === "friend_request"),
  ]
  const attentionChannelIds = new Set(attentionScopes.map((row) => row.channelId))
  const retainedChannels = channels.filter((row) => (
    attentionChannelIds.has(row.id)
      || row.serverId === null
      || row.serverId === undefined
      || retainedServerIds.has(row.serverId)
  ))
  const retainedChannelIds = new Set(retainedChannels.map((row) => row.id))
  const retiredIds = new Set(retired.keys())
  const directoryRows = { servers: rows("servers"), channels: retainedChannels, serverMemberships: rows("serverMemberships"), channelMemberships: rows("channelMemberships"), profiles: rows("profiles"), friendships: rows("friendships") }
  const references = new Map<string, AuxiliaryReadReference>()
  if (userId && previous) {
    const previousMembers = previous.snapshot.clientState.queries.flatMap(query => {
      if (!isCommunityDbCollectionKey(query.queryKey) || query.queryKey[2] !== userId || query.queryKey[3] !== "serverMemberships" || !Array.isArray(query.state.data)) return []
      return query.state.data.flatMap((value: unknown) => {
        if (!value || typeof value !== "object" || !("viewer" in value) || value.viewer !== true || !("userId" in value) || value.userId !== userId) return []
        const parsed = communityCollectionSchemas.serverMemberships.safeParse(value)
        return parsed.success ? [parsed.data] : []
      })
    })
    for (const query of previous.snapshot.clientState.queries) {
      if (query.state.dataUpdatedAt <= 0 || Date.now() - query.state.dataUpdatedAt > PERSIST_MAX_AGE_MS) continue
      const directory = readDirectoryWindow(query.queryKey, query.state.data)
      const bot = directory ? undefined : readBotDirectoryWindow(query.queryKey, query.state.data)
      const display = directory || bot ? undefined : readDisplayWindow(query.queryKey, query.state.data)
      if (!directory && !bot && !display) continue
      const reads = directory ? directory.kind === "members" ? directory.data.pages : [directory.data]
        : bot ? bot.kind === "bot-audit" ? bot.data.pages : [bot.data] : [display!.data]
      const epochs = new Set(reads.flatMap(read => read.auxiliaryReadEpoch ? [read.auxiliaryReadEpoch] : []))
      if (!epochs.size) continue
      references.set(JSON.stringify(query.queryKey), { epochs, changed: previous.changed,
        scopes: directory ? directoryWindowScopeKeys(directory, { serverMemberships: previousMembers }, userId) : bot ? botDirectoryWindowScopeKeys(bot) : displayWindowScopeKeys(display!) })
    }
  }
  type AuxiliaryCandidate = { query: typeof client.clientState.queries[number]; retired: Set<string> } & (
    { family: "directory"; window: DirectoryWindow } | { family: "bot"; window: BotDirectoryWindow } | { family: "display"; window: DisplayWindow }
  )
  const queriesNewestFirst = userId
    ? client.clientState.queries.slice().sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)
    : []
  const auxiliaryDirectories = userId ? queriesNewestFirst
    .flatMap((query): AuxiliaryCandidate[] => {
      const input = readDirectoryWindow(query.queryKey, query.state.data)
      const windowRetired = input && directoryWindowRetiredKeys(input, retired, references.get(JSON.stringify(query.queryKey)))
      const window = input && projectDirectoryWindow(input, directoryRows, windowRetired)
      if (window && directoryWindowComplete(window, directoryRows, userId, windowRetired)) return [{ family: "directory", query, window, retired: windowRetired! }]
      const botWindow = readBotDirectoryWindow(query.queryKey, query.state.data)
      if (!currentDisplayTime(query)) return []
      if (botWindow) {
        const botRetired = botDirectoryWindowRetiredKeys(botWindow, retired, references.get(JSON.stringify(query.queryKey)))
        return botDirectoryWindowComplete(botWindow, directoryRows, userId, botRetired) ? [{ family: "bot", query, window: botWindow, retired: botRetired }] : []
      }
      const display = readDisplayWindow(query.queryKey, query.state.data)
      if (!display) return []
      const displayRetired = displayWindowRetiredKeys(display, retired, references.get(JSON.stringify(query.queryKey)))
      return displayWindowComplete(display, { ...directoryRows, messages: rows("messages") }, userId, domain, displayRetired)
        ? [{ family: "display", query, window: display, retired: displayRetired }] : []
    }).slice(0, MAX_PERSISTED_DIRECTORY_WINDOWS) : []
  const directoryWindows = auxiliaryDirectories.flatMap(candidate => candidate.family === "directory" ? [candidate] : [])
  const botWindows = auxiliaryDirectories.flatMap(candidate => candidate.family === "bot" ? [candidate] : [])
  const displayWindows = auxiliaryDirectories.flatMap(candidate => candidate.family === "display" ? [candidate] : [])
  const directoryServerMemberships = new Set(directoryWindows.flatMap(({ window }) => directoryWindowServerMembershipIds(window)))
  const directoryChannelMemberships = new Set(directoryWindows.flatMap(({ window }) => directoryWindowChannelMembershipIds(window)))
  let forumWindows = 0
  let auxiliaryWindows = 0
  const pageLists = userId ? queriesNewestFirst
    .flatMap(query => {
      const window = readPageListWindow(query.queryKey, query.state.data)
      const auxiliary = window && (window.kind === "pins" || window.kind === "threads" || window.kind === "forum-tags" || window.kind === "forum-counts")
      if (!window || window.kind === "forum" && forumWindows >= 20
        || auxiliary && auxiliaryWindows >= MAX_PERSISTED_MESSAGE_SCOPES
        || !pageListWindowComplete(window, { servers: rows("servers"), channels: retainedChannels, messages: rows("messages"), profiles: rows("profiles"), friendships: rows("friendships") }, retiredIds)) return []
      if (window.kind === "forum") forumWindows++
      if (auxiliary) auxiliaryWindows++
      return [{ query, window }]
    }) : []
  const pageListDependencies = new Set([...pageLists.flatMap(({ window }) => pageListMessageIds(window, retainedChannels, rows("messages"))),
    ...displayWindows.flatMap(({ window }) => window.kind === "reactions" ? [window.messageId] : [])])
  const retainedDmIds = new Set(
    retainedChannels.filter((row) => row.type === "dm").map((row) => row.id),
  )
  const allMessages = retired.size ? rows("messages")
    .filter((row) => !retired.has(row.channelId) && !retired.has(auxiliaryWindowScopeKey({ kind: "message", id: row.id }))) : rows("messages")
  const messagesByScope = new Map<string, typeof allMessages>()
  for (const message of allMessages) {
    if (!retainedChannelIds.has(message.channelId)) continue
    const rows = messagesByScope.get(message.channelId) ?? []
    rows.push(message)
    messagesByScope.set(message.channelId, rows)
  }
  const compareMessagesNewest = (a: typeof allMessages[number], b: typeof allMessages[number]) => (
    (b.seq ?? -1) - (a.seq ?? -1)
    || String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? ""))
    || b.id.localeCompare(a.id)
  )
  const attentionMessageIds = new Set(retainedAttentionItems.flatMap((row) => (
    row.messageId ? [row.messageId] : []
  )))
  const windowRows = { channels: retainedChannels, servers: rows("servers"), channelMemberships: rows("channelMemberships"), messages: allMessages, profiles: rows("profiles") }
  const preindexedWindowRows = userId ? buildMessageWindowRowIndex(windowRows, userId) : undefined
  const messageById = preindexedWindowRows?.messagesById ?? new Map(allMessages.map(row => [row.id, row]))
  const messageWindowsByChannel = new Map<string, {
    query: typeof client.clientState.queries[number]
    window: PersistedMessageWindow
    primary: boolean
    latestUpdatedAt: number
  }>()
  if (userId) for (const query of queriesNewestFirst) {
    if (query.state.status !== "success" && !query.state.dataUpdatedAt) continue
    const candidate = readPersistedMessageWindow(query.queryKey, query.state.data, query.state.dataUpdatedAt)
    const window = candidate && boundPersistedMessageWindow(candidate, messageById, MAX_PERSISTED_MESSAGES_PER_SCOPE)
    if (!window || !persistedMessageWindowComplete(window, windowRows, userId, retiredIds, preindexedWindowRows)) continue
    const identity = messageWindowIdentity(query.queryKey)
    const primary = identity?.initial.mode === "newest" && identity.tag === null
    const existing = messageWindowsByChannel.get(window.channelId)
    if (!existing) {
      messageWindowsByChannel.set(window.channelId, {
        query,
        window,
        primary,
        latestUpdatedAt: query.state.dataUpdatedAt,
      })
      continue
    }
    const latestUpdatedAt = Math.max(existing.latestUpdatedAt, query.state.dataUpdatedAt)
    if (primary && !existing.primary) {
      messageWindowsByChannel.set(window.channelId, { query, window, primary, latestUpdatedAt })
    } else if (latestUpdatedAt !== existing.latestUpdatedAt) {
      existing.latestUpdatedAt = latestUpdatedAt
    }
  }
  const messageWindows = [...messageWindowsByChannel.values()]
    .sort((left, right) => right.latestUpdatedAt - left.latestUpdatedAt)
    .slice(0, MAX_PERSISTED_MESSAGE_SCOPES)
    .map(({ query, window }) => ({ query, window }))
  const windowScopes = new Set(messageWindows.map(({ window }) => window.channelId))
  const ordinaryScopes = [...messagesByScope.values()].map(rows => rows.slice().sort(compareMessagesNewest))
    .sort((a, b) => compareMessagesNewest(a[0]!, b[0]!))
  const retainedMessages = messageWindows.flatMap(({ window }) => messageWindowMessageIds(window).map(id => messageById.get(id)!))
  const retainedIdsByChannel = new Map<string, Set<string>>()
  for (const row of retainedMessages) {
    let ids = retainedIdsByChannel.get(row.channelId)
    if (!ids) { ids = new Set(); retainedIdsByChannel.set(row.channelId, ids) }
    ids.add(row.id)
  }
  const ordinaryScopeIds = new Set(windowScopes)
  for (const scope of ordinaryScopes) {
    const channelId = scope[0]!.channelId
    if (!ordinaryScopeIds.has(channelId) && ordinaryScopeIds.size >= MAX_PERSISTED_MESSAGE_SCOPES) continue
    ordinaryScopeIds.add(channelId)
    const selected = retainedIdsByChannel.get(channelId) ?? new Set<string>()
    const added = scope.filter(row => !selected.has(row.id)).slice(0, MAX_PERSISTED_MESSAGES_PER_SCOPE - selected.size)
    if (added.length > 0) {
      retainedMessages.push(...added)
      retainedIdsByChannel.set(channelId, selected)
      for (const row of added) selected.add(row.id)
    }
  }
  const windowDependencies = new Set(messageWindows.flatMap(({ window }) => messageWindowDependencies(window, allMessages, messageById)))
  const retainedMessageIds = new Set(retainedMessages.map((row) => row.id))
  for (const message of allMessages) {
    if ((attentionMessageIds.has(message.id) || pageListDependencies.has(message.id) || windowDependencies.has(message.id)) && !retainedMessageIds.has(message.id)) {
      retainedMessages.push(message)
      retainedMessageIds.add(message.id)
    }
  }
  const retainedMessageChannelIds = new Set(retainedMessages.map((row) => row.channelId))
  const durableChannelIds = new Set([...retainedChannelIds, ...retainedMessageChannelIds])
  const retainedServerMemberships = rows("serverMemberships").filter((row) => row.viewer || directoryServerMemberships.has(row.id))
  const channelMemberships = rows("channelMemberships")
  const retainedChannelMemberships = channelMemberships.filter((row) => (
    durableChannelIds.has(row.channelId)
      && (
        row.userId === userId
        || row.relation === "access" && retainedDmIds.has(row.channelId)
        || directoryChannelMemberships.has(row.id)
      )
  ))
  const referencedProfileIds = new Set<string>()
  if (userId) referencedProfileIds.add(userId)
  for (const row of rows("servers")) referencedProfileIds.add(row.ownerId)
  for (const row of retainedServerMemberships) referencedProfileIds.add(row.userId)
  for (const row of retainedChannelMemberships) referencedProfileIds.add(row.userId)
  for (const row of rows("friendships")) referencedProfileIds.add(row.userId)
  for (const id of communityMessageProfileIds(retainedMessages)) referencedProfileIds.add(id)
  for (const row of retainedAttentionItems) if (row.actorUserId) referencedProfileIds.add(row.actorUserId)
  for (const { window } of directoryWindows) {
    for (const id of directoryWindowProfileIds(window, { friendships: rows("friendships") })) referencedProfileIds.add(id)
  }
  for (const { window } of botWindows) {
    if (window.kind !== "admin-channels") referencedProfileIds.add(window.botId)
  }
  for (const { window } of displayWindows) {
    if (window.kind === "reactions") {
      for (const actor of window.data.actors) referencedProfileIds.add(actor.userId)
    }
  }
  for (const { window } of pageLists) {
    if (window.kind === "forum") {
      for (const thread of window.data.pages[0].threads) {
        for (const id of thread.participantIds) referencedProfileIds.add(id)
      }
    }
  }
  const allProfiles = rows("profiles")
  const unreferencedProfileIds = new Set<string>()
  for (let i = allProfiles.length - 1; i >= 0 && unreferencedProfileIds.size < MAX_PERSISTED_UNREFERENCED_PROFILES; i--) {
    const profile = allProfiles[i]!
    if (referencedProfileIds.has(profile.id) || (profile.kind === "bot" && profile.ownerUserId === userId)) continue
    unreferencedProfileIds.add(profile.id)
  }
  const retainedProfiles = allProfiles.filter(
    (row) => referencedProfileIds.has(row.id)
      || (row.kind === "bot" && row.ownerUserId === userId)
      || unreferencedProfileIds.has(row.id),
  )
  const windowed: Partial<Record<CommunityCollectionName, unknown[]>> = {
    ...Object.fromEntries(canonical),
    categories: rows("categories").filter(
      (row) => retainedServerIds.has(row.serverId),
    ),
    channels: retainedChannels,
    serverMemberships: retainedServerMemberships,
    channelMemberships: retainedChannelMemberships,
    messages: retainedMessages,
    readStates: rows("readStates").filter((row) => !retired.has(row.channelId)),
    notificationSettings: rows("notificationSettings").filter((row) => !row.channelId || !retired.has(row.channelId)),
    attentionScopes,
    attentionItems: retainedAttentionItems,
    profiles: retainedProfiles,
  }
  for (const q of client.clientState.queries) {
    if (!isCommunityDbCollectionKey(q.queryKey)) continue
    if (!userId || q.queryKey[2] !== userId) continue
    const collectionName = q.queryKey[3] as CommunityCollectionName
    const data = windowed[collectionName]
    if (data) queries.push({ ...q, state: { ...q.state, data } })
  }
  for (const { query, window } of pageLists) {
    if (!pageListWindowComplete(window, { servers: rows("servers"), channels: retainedChannels, messages: retainedMessages, profiles: retainedProfiles, friendships: rows("friendships") }, retiredIds)) continue
    queries.push({ ...query, state: { ...query.state, data: window.data, status: "success", error: null, errorUpdatedAt: 0,
      errorUpdateCount: 0, isInvalidated: true, fetchFailureCount: 0, fetchFailureReason: null, fetchStatus: "idle", fetchMeta: null } })
  }
  for (const { query, window, retired: windowRetired } of directoryWindows) {
    if (!userId || !directoryWindowComplete(window, { ...directoryRows, profiles: retainedProfiles, serverMemberships: retainedServerMemberships, channelMemberships: retainedChannelMemberships }, userId, windowRetired)) continue
    queries.push({ ...query, state: { ...query.state, data: window.data, status: "success", error: null, errorUpdatedAt: 0,
      errorUpdateCount: 0, isInvalidated: true, fetchFailureCount: 0, fetchFailureReason: null, fetchStatus: "idle", fetchMeta: null } })
  }
  for (const { query, window, retired: windowRetired } of botWindows) {
    if (!userId || !botDirectoryWindowComplete(window, { ...directoryRows, profiles: retainedProfiles, serverMemberships: retainedServerMemberships }, userId, windowRetired)) continue
    queries.push({ ...query, state: { ...query.state, data: window.data, status: "success", error: null, errorUpdatedAt: 0,
      errorUpdateCount: 0, isInvalidated: true, fetchFailureCount: 0, fetchFailureReason: null, fetchStatus: "idle", fetchMeta: null } })
  }
  for (const { query, window, retired: windowRetired } of displayWindows) {
    if (displayWindowComplete(window, { ...directoryRows, profiles: retainedProfiles, messages: retainedMessages, serverMemberships: retainedServerMemberships, channelMemberships: retainedChannelMemberships }, userId, domain, windowRetired)) queries.push(displayQuery(query, window))
  }
  const postWindowRows = { ...windowRows, profiles: retainedProfiles, messages: retainedMessages, channelMemberships: retainedChannelMemberships }
  const preindexedPostWindowRows = userId && messageWindows.length > 0 ? buildMessageWindowRowIndex(postWindowRows, userId) : undefined
  for (const { query, window } of messageWindows) {
    if (!userId || !persistedMessageWindowComplete(window, postWindowRows, userId, retiredIds, preindexedPostWindowRows)) continue
    queries.push({ ...query, state: { ...query.state, data: window.data, status: "success", error: null, errorUpdatedAt: 0,
      errorUpdateCount: 0, isInvalidated: true, fetchFailureCount: 0, fetchFailureReason: null, fetchStatus: "idle", fetchMeta: null } })
  }
  const qualifiedDirectories = new Map<string, ServerDirectoryWindow>()
  for (const q of client.clientState.queries) {
    if (!userId || !isServerDirectoryWindowKey(q.queryKey)) continue
    const directory = readServerDirectoryWindow(q.state.data)
    if (!directory || directory.serverId !== q.queryKey[2] || directory.channelIds.some(id => retired.has(id))
      || !serverDirectoryWindowComplete(directory, { servers: rows("servers"), categories: rows("categories"), channels: retainedChannels }, userId, directory.serverId)) continue
    qualifiedDirectories.set(directory.serverId, directory)
    queries.push({ ...q, state: { ...q.state, data: directory } })
  }
  const retiredServerIds = new Set(rows("channels").filter(row => retired.has(row.id)).map(row => row.serverId))
  for (const q of client.clientState.queries) {
    if (!userId || !isForumSidebarWindowKey(q.queryKey)) continue
    const data = readForumSidebarWindowResult(q.state.data)
    if (!data || data.window.serverId !== q.queryKey[2] || retiredServerIds.has(data.window.serverId)
      || data.window.parents.some(id => retired.has(id))
      || [...data.window.base, ...(data.window.retained?.disposition === "eligible" ? [data.window.retained.reference] : [])].some(row => retired.has(row.id) || retired.has(row.parentChannelId))
      || !forumSidebarWindowComplete(data.window, { directory: qualifiedDirectories.get(data.window.serverId), servers: rows("servers"), channels: retainedChannels, channelMemberships: retainedChannelMemberships, messages: retainedMessages }, userId, data.window.serverId, null, Date.now() + data.serverClockOffsetMs)) continue
    queries.push({ ...q, state: { ...q.state, data, status: "success", error: null, errorUpdatedAt: 0,
      errorUpdateCount: 0, isInvalidated: true, fetchFailureCount: 0, fetchFailureReason: null, fetchStatus: "idle", fetchMeta: null } })
  }
  for (const q of client.clientState.queries) {
    if (!userId || !isChannelRefPointersKey(q.queryKey)) continue
    const pointers = readChannelRefPointers(q.state.data)
    const scrubbed = pointers && scrubChannelRefPointers(pointers, { servers: rows("servers"), channels: retainedChannels }, userId, retiredIds)
    if (!scrubbed) continue
    queries.push({ ...q, state: { ...q.state, data: scrubbed, status: "success", error: null, errorUpdatedAt: 0,
      errorUpdateCount: 0, isInvalidated: true, fetchFailureCount: 0, fetchFailureReason: null, fetchStatus: "idle", fetchMeta: null } })
  }
  return {
    ...client,
    clientState: { ...client.clientState, queries, mutations: [] },
  }
}

export type PersisterRetirementStatus = "current" | "account" | "device"
export type QualifiedPersister = Persister & { dehydrateCoalesceMs?: number; stopPersisting: () => void; flushPendingPersist?: () => Promise<void>; rememberAccountIdentity: (identity: PersistedAccountIdentity, assertCurrent: () => void) => Promise<void>; isCurrent: (options?: { fallbackOnTimeout?: boolean }) => Promise<boolean>; getRetirementStatus?: (options?: { fallbackOnTimeout?: boolean }) => Promise<PersisterRetirementStatus>; retireAccount: () => Promise<void>; retireChannels: (ids: Iterable<string>, deleted?: boolean) => Promise<void>; retireAuxiliaryScopes: (scopes: Iterable<AuxiliaryWindowScope>) => Promise<void>; captureAuxiliaryReadEpoch: () => Promise<string | undefined> }
function isPersistedCacheBlobKey(key: IDBValidKey): key is string {
  return isVideoPreviewCacheKey(key)
    || isHtmlPreviewHeightCacheKey(key)
    || isHtmlPreviewSourceCacheKey(key)
    || isGenUiSourceCacheKey(key)
    || isMessageOutboxCacheKey(key)
    || typeof key === "string" && /^alook:(?:qc:[^:]+|business:v\d+):[^:]+(?::application)?:client$/.test(key)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}\u00A0B`
  const units = ["KB", "MB", "GB"] as const
  let value = bytes / 1024
  let unitIndex = 0
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  return `${Number(value.toFixed(1))}\u00A0${units[unitIndex]}`
}

const strippedSelfProfileReadSchema = CommunitySelfProfileReadSchema.strip()

export async function readPersistedAccountIdentity(): Promise<PersistedAccountIdentity | undefined> {
  const token = beginColdIdentityHandoff()
  return withIdbTimeout(cacheTransaction("readonly", async store => {
    const identity = await readPersistedAccountClaim(store)
    if (!identity) return undefined
    const key = blobKeyFor(identity.id)
    const current = await readEligibility(store, key, identity.id)
    if (current.device !== identity.device || current.account !== identity.account
      || communityScopeEpoch(current.scope) !== identity.scope || !isChannelFences(current.channels)) return undefined
    const raw = await promisifyRequest<unknown>(store.get(key))
    if (typeof raw !== "string") return undefined
    const decoded = decodeDiskSnapshot(raw)
    if (!decoded || decoded.ownerEpochs.device !== identity.device || decoded.ownerEpochs.account !== identity.account) return undefined
    const queries = decoded.snapshot.clientState?.queries
    if (!Array.isArray(queries)) return undefined
    let profiles: CommunityCollectionRows["profiles"][] | undefined
    for (const query of queries) {
      if (!isCommunityDbCollectionKey(query.queryKey) || query.queryKey[2] !== identity.id || query.queryKey[3] !== "profiles") continue
      const parsed = parsePersistedCommunityCollection("profiles", query.state.data)
      if (parsed) profiles = parsed as CommunityCollectionRows["profiles"][]
    }
    const self = strippedSelfProfileReadSchema.safeParse(profiles?.find(profile => profile.id === identity.id))
    if (!self.success || self.data.id !== identity.id) return undefined
    rememberColdIdentityHandoff(token, key, identity.id, identity, raw, decoded)
    return { id: identity.id, email: identity.email }
  }), IDB_RESTORE_TIMEOUT_MS, undefined, invalidateColdIdentityHandoff)
}

export async function retirePersistedAccountIdentity(identity: AccountIdentityRecord, assertCurrent: () => void): Promise<void> {
  invalidateColdIdentityHandoff()
  const retired = await cacheTransaction("readwrite", async store => {
    const current = await readEligibility(store, blobKeyFor(identity.id), identity.id)
    assertCurrent()
    if (current.device !== identity.device || current.account !== identity.account || communityScopeEpoch(current.scope) !== identity.scope) return false
    await clearAccountRows(store, identity.id)
    return true
  })
  if (retired) {
    notifyAccountStorageReset()
    publishCacheInvalidation()
  }
}

function boundDomainWindows(payloads: Array<{ domain: DisplayDomain; snapshot: PersistedClient }>) {
  const auxiliary = (query: PersistedQuery, domain: DisplayDomain) => readDisplayWindow(query.queryKey, query.state.data)?.domain === domain
    || domain === "community" && (readDirectoryWindow(query.queryKey, query.state.data) !== undefined || readBotDirectoryWindow(query.queryKey, query.state.data) !== undefined)
  const identity = (domain: DisplayDomain, query: PersistedQuery) => JSON.stringify([domain, query.queryKey])
  const allowed = new Set(payloads.flatMap(({ domain, snapshot }) => snapshot.clientState.queries
    .filter(query => auxiliary(query, domain)).map(query => ({ identity: identity(domain, query), time: query.state.dataUpdatedAt })))
    .sort((a, b) => b.time - a.time || a.identity.localeCompare(b.identity)).slice(0, MAX_PERSISTED_DIRECTORY_WINDOWS).map(row => row.identity))
  return payloads.map(({ domain, snapshot }) => ({ ...snapshot, clientState: { ...snapshot.clientState, mutations: [],
    queries: snapshot.clientState.queries.filter(query => !auxiliary(query, domain) || allowed.has(identity(domain, query))) } }))
}

/** Native TanStack persister, qualified against durable device/account epochs. */
export function createIdbPersister(
  userId: string | null,
  domain: DisplayDomain = "community",
  options?: { throttleTime?: number },
): QualifiedPersister {
  const key = blobKeyFor(userId, domain)
  let isCurrentFn: (options?: { fallbackOnTimeout?: boolean }) => Promise<boolean> = async () => false
  const core = createAccountIdbPersisterCore({
    key,
    userId,
    throttleTime: options?.throttleTime,
    deferSerialize: domain !== "application",
    writeClient: async ({ store, rawClient, current, expected, device, account, canCommit, markCommitted }) => {
      const prior = decodeDiskSnapshot(await promisifyRequest<unknown>(store.get(key)))
      const reference = prior && prior.ownerEpochs.device === device && prior.ownerEpochs.account === account && prior.snapshot.buster === PERSIST_BUSTER
        && Date.now() - prior.snapshot.timestamp <= PERSIST_MAX_AGE_MS
        ? { snapshot: prior.snapshot, changed: new Set(changedChannelFences(current, prior.fences).keys()) } : undefined
      const snapshot = scrubDehydratedClient(rawClient, userId, changedChannelFences(current, expected), reference, domain)
      const peerDomain: DisplayDomain = domain === "community" ? "application" : "community"
      const peerKey = blobKeyFor(userId, peerDomain)
      const [peerRaw, peerScope] = await Promise.all([promisifyRequest<unknown>(store.get(peerKey)), promisifyRequest<unknown>(store.get(scopeEpochKey(peerKey)))])
      const peer = decodeDiskSnapshot(peerRaw)
      const qualifiedPeer = peer && communityScopeEpoch(peerScope) && peer.ownerEpochs.device === device && peer.ownerEpochs.account === account
        && peer.snapshot.timestamp > 0 && Date.now() - peer.snapshot.timestamp <= PERSIST_MAX_AGE_MS ? peer : undefined
      const [bounded, boundedPeer] = boundDomainWindows([{ domain, snapshot }, ...(qualifiedPeer ? [{ domain: peerDomain, snapshot: qualifiedPeer.snapshot }] : [])])
      if (canCommit()) {
        markCommitted()
        store.put(JSON.stringify({ ...bounded, version: PERSIST_VERSION, ownerEpochs: { device, account }, channelFences: [...current] }), key)
        if (qualifiedPeer && boundedPeer && boundedPeer.clientState.queries.length !== qualifiedPeer.snapshot.clientState.queries.length)
          store.put(JSON.stringify({ ...boundedPeer, version: PERSIST_VERSION, ownerEpochs: qualifiedPeer.ownerEpochs, channelFences: [...qualifiedPeer.fences] }), peerKey)
      }
    },
    restoreDecoded: (decoded, current) => {
      const snapshot = scrubDehydratedClient(decoded.snapshot, userId, changedChannelFences(current, decoded.fences), undefined, domain)
      if (!snapshot.timestamp || Date.now() - snapshot.timestamp <= PERSIST_MAX_AGE_MS) return snapshot
      if (domain === "application") return snapshot
      const profiles = snapshot.clientState.queries.filter(query => isCommunityDbCollectionKey(query.queryKey)
        && query.queryKey[2] === userId && query.queryKey[3] === "profiles" && Array.isArray(query.state.data) && query.state.data.length > 0)
      return profiles.length ? { ...snapshot, timestamp: Date.now(), clientState: { queries: profiles, mutations: [] } } : snapshot
    },
    onRestoreTimeoutCheck: () => isCurrentFn(),
  })
  const { eligibility, discardInitialSnapshot } = core
  const getRetirementStatus = (options?: { fallbackOnTimeout?: boolean }): Promise<PersisterRetirementStatus> => {
    const fallback: PersisterRetirementStatus = options?.fallbackOnTimeout ? "current" : "device"
    return withIdbTimeout(
      (async () => {
        try {
          const expected = await eligibility
          return await cacheTransaction("readonly", async (store) => {
            const current = await readEligibility(store, key, userId)
            if (current.device !== expected.device) return "device"
            if (
              communityScopeEpoch(current.scope) !== expected.scope
              || current.account !== expected.account
              || !isChannelFences(current.channels)
            ) {
              return "account"
            }
            return "current"
          })
        } catch {
          return fallback
        }
      })(),
      IDB_RESTORE_TIMEOUT_MS,
      fallback,
    )
  }
  const isCurrent = (options?: { fallbackOnTimeout?: boolean }) =>
    getRetirementStatus(options).then((status) => status === "current")
  isCurrentFn = isCurrent
  return Object.assign(core.persister, {
    dehydrateCoalesceMs: options?.throttleTime && options.throttleTime > 0 ? DEHYDRATE_COALESCE_MS : 0,
    stopPersisting: core.stopPersisting,
    flushPendingPersist: core.flushPendingPersist,
    rememberAccountIdentity: (identity: PersistedAccountIdentity, assertCurrent: () => void) => withEligiblePersister(
      key, userId, eligibility, "readwrite", undefined, async store => {
        assertCurrent()
        if (domain !== "community" || identity.id !== userId || !identity.email) return
        const { device, account, scope } = await eligibility
        assertCurrent()
        store.put({ id: identity.id, email: identity.email, version: PERSIST_VERSION, device, account, scope }, LAST_ACCOUNT_KEY)
      },
    ),
    isCurrent,
    getRetirementStatus,
    retireChannels: (ids: Iterable<string>, deleted = false) => {
      invalidateColdIdentityHandoff()
      discardInitialSnapshot()
      return withEligiblePersister(key, userId, eligibility, "readwrite", undefined, (store, current) => retireChannelRows(store, key, userId, current, ids, deleted, domain))
    },
    retireAuxiliaryScopes: (scopes: Iterable<AuxiliaryWindowScope>) => {
      invalidateColdIdentityHandoff()
      discardInitialSnapshot()
      const ids = [...scopes].map(auxiliaryWindowScopeKey)
      if (!ids.length) return Promise.resolve()
      ids.push(AUXILIARY_READ_EPOCH_KEY)
      return withEligiblePersister(key, userId, eligibility, "readwrite", undefined, (store, current) => retireChannelRows(store, key, userId, current, ids, true, domain))
    },
    captureAuxiliaryReadEpoch: () => withEligiblePersister(key, userId, eligibility, "readonly", undefined, (_store, current) => Promise.resolve(current.get(AUXILIARY_READ_EPOCH_KEY)?.epoch)).catch(() => undefined),
    retireAccount: core.retireAccount,
  })
}

async function retireChannelRows(store: IDBObjectStore, key: string, userId: string | null, current: Map<string, ChannelDiskFence>, ids: Iterable<string>, deleted: boolean, domain: DisplayDomain = "community") {
  const scopes = [...ids]
  if (!scopes.length) return
  await clearAccountRows(store, userId, true)
  const fences = new Map(current)
  for (const id of scopes) fences.set(id, { epoch: crypto.randomUUID(), deleted: deleted || fences.get(id)?.deleted === true })
  store.put(fences, channelFenceKey(userId))
  await clearVideoPreviewChannels(store, userId, scopes)
  await clearHtmlPreviewHeightChannels(store, userId, scopes)
  await clearHtmlPreviewSourceChannels(store, userId, scopes)
  await clearGenUiSourceChannels(store, userId, scopes)
  await clearMessageOutboxChannels(store, userId, scopes)
  const decoded = decodeDiskSnapshot(await promisifyRequest<unknown>(store.get(key)))
  if (decoded) {
    const snapshot = scrubDehydratedClient(decoded.snapshot, userId, changedChannelFences(fences, decoded.fences), undefined, domain)
    store.put(JSON.stringify({ ...snapshot, version: PERSIST_VERSION, ownerEpochs: decoded.ownerEpochs, channelFences: [...fences] }), key)
  } else store.delete(key)
}

export async function clearPersistedCache(userId: string | null): Promise<void> {
  invalidateColdIdentityHandoff()
  invalidateVideoMemoryDimensionsCache()
  invalidateHtmlPreviewHeightMemoryCache()
  invalidateHtmlPreviewSourceMemoryCache()
  invalidateGenUiSourceMemoryCache()
  notifyAccountStorageReset()
  await cacheTransaction("readwrite", (store) => clearAccountRows(store, userId), { timeoutMs: IDB_RETIRE_TIMEOUT_MS })
  publishCacheInvalidation()
}

export async function getPersistedCacheSizeBytes(signal?: AbortSignal): Promise<number> {
  if (signal?.aborted) throw new DOMException("Cancelled cache size read", "AbortError")
  const bytes = await cacheTransaction("readonly", (store) => new Promise<number>((resolve, reject) => {
    let total = 0
    const encoder = new TextEncoder()
    const request = store.openCursor()
    request.onerror = () => {
      recordClientErrorBreadcrumb("idb:err")
      reject(request.error ?? new DOMException("IndexedDB cache size cursor failed", "UnknownError"))
    }
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) { resolve(total); return }
      if (isPersistedCacheBlobKey(cursor.key) && typeof cursor.value === "string") {
        total += encoder.encode(cursor.value).byteLength
      } else if (isVideoPreviewCacheKey(cursor.key)) {
        total += videoPreviewSizeBytes(cursor.value)
      } else if (isHtmlPreviewHeightCacheKey(cursor.key)) {
        total += htmlPreviewHeightSizeBytes(cursor.value)
      } else if (isHtmlPreviewSourceCacheKey(cursor.key)) {
        total += htmlPreviewSourceSizeBytes(cursor.value)
      } else if (isGenUiSourceCacheKey(cursor.key)) {
        total += genUiSourceSizeBytes(cursor.value)
      } else if (isMessageOutboxCacheKey(cursor.key)) {
        total += messageOutboxSizeBytes(cursor.value)
      }
      cursor.continue()
    }
  }))
  if (signal?.aborted) throw new DOMException("Cancelled cache size read", "AbortError")
  const legacyBytes = await getLegacyChatCacheSizeBytes(signal)
  const publicBytes = await getPublicWorkerCacheSizeBytes(signal)
  if (signal?.aborted) throw new DOMException("Cancelled cache size read", "AbortError")
  return bytes + legacyBytes + publicBytes
}

/** Clear this device, including qualified writers with no payload yet. */
export async function clearAllPersistedCaches(): Promise<void> {
  invalidateColdIdentityHandoff()
  invalidateVideoMemoryDimensionsCache()
  invalidateHtmlPreviewHeightMemoryCache()
  invalidateHtmlPreviewSourceMemoryCache()
  invalidateGenUiSourceMemoryCache()
  notifyAccountStorageReset()
  await cacheTransaction("readwrite", (store) => new Promise<void>((resolve, reject) => {
    store.delete(LAST_ACCOUNT_KEY)
    store.put(crypto.randomUUID(), DEVICE_EPOCH_KEY)
    const request = store.openCursor()
    request.onerror = () => {
      recordClientErrorBreadcrumb("idb:err")
      reject(request.error ?? new DOMException("IndexedDB clear all caches cursor failed", "UnknownError"))
    }
    request.onsuccess = () => {
      const cursor = request.result
      if (!cursor) { resolve(); return }
      if (isPersistedCacheBlobKey(cursor.key)) cursor.delete()
      cursor.continue()
    }
  }))
  try {
    const results = await Promise.allSettled([clearLegacyChatCaches(), clearPublicWorkerCaches()])
    for (const result of results) if (result.status === "rejected") throw result.reason
  } finally { publishCacheInvalidation() }
}
