import { completeCommunityPublication } from "@/lib/community-db/sync"
import { CommunityMessageResourceSchema, type CommunityMessageRefs } from "@alook/shared"
import { CancelledError, hashKey, queryOptions, type Query, type QueryClient, type QueryKey } from "@tanstack/react-query"
import { webSdk } from "@/lib/alook-sdk"
import { loadCommunityRequest } from "@/lib/community/account-cache-lifecycle"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { channelMembershipKey } from "@/lib/community-db/schema"
import { readCommunityCollectionRow } from "@/lib/community-db/write"
import { assertCommunityLiveSnapshotTokenCurrent, captureCommunityLiveSnapshotToken, publishCommunityMessages, retireCommunityChannelReading, getCanonicalCommunityMessages, getCanonicalCommunityMessageResources } from "@/lib/community-db/sync"
import { verifiedArchivedForumEntry } from "@/lib/community/navigation/conversation-qualification"
import { ConversationReadTimeoutError, withConversationReadDeadline, isConversationAnchorMissingError } from "@/lib/community/navigation/conversation-read"
import { ApiError, isAbortError } from "@/lib/errors"
import { observeDesktopOnboardingSetupReplies } from "@/lib/community/desktop-onboarding-bridge"
import { communityKeys } from "@/lib/query-keys"
import { getCommunityRuntime } from "@/stores/community/runtime-owner"
import { messageScopeKey } from "@/stores/community/message-stream-store"
import { messageWindowPage, type CanonicalMessage, type MessageInput, type MessagesPage, type MessagesReadPage, type MessagesPageParam, type MessagesWindowPage, type MessageWindowData } from "@/lib/community/models/message"
import {
  buildMessagesQuery, messageWindowIdentity, normalizeLeadingNewestTailParam,
  viewportFillFetchMeta, type InitialMessageWindow,
} from "@/lib/community/messages/message-window"

const strippedMessageResourceSchema = CommunityMessageResourceSchema.strip()
const NOT_CAUGHT_UP_ERROR = "Messages have not caught up yet"
const defaultRetainedOwner = {}
const retainedWindowOwners = new WeakMap<Query, Set<object>>()

export function markMessageWindowRetained(queryClient: QueryClient, key: QueryKey, retained = true, owner: object = defaultRetainedOwner): void {
  const query = queryClient.getQueryCache().find({ queryKey: key, exact: true })
  if (!query) return
  let owners = retainedWindowOwners.get(query)
  if (retained) {
    if (!owners) { owners = new Set(); retainedWindowOwners.set(query, owners) }
    owners.add(owner)
  } else if (owners) {
    owners.delete(owner)
    if (owners.size === 0) retainedWindowOwners.delete(query)
  }
}

export function isMessageWindowRetained(queryClient: QueryClient, key: QueryKey): boolean {
  const query = queryClient.getQueryCache().find({ queryKey: key, exact: true })
  return !!query && (retainedWindowOwners.get(query)?.size ?? 0) > 0
}

type GapRepairScope = { kind: "channel" | "dm"; scopeId: string; serverId?: string }
function isMessageCache(value: unknown): value is MessageWindowData { return !!value && typeof value === "object" && Array.isArray((value as MessageWindowData).pages) && Array.isArray((value as MessageWindowData).pageParams) }
function messagesKey(scope: GapRepairScope) { return scope.kind === "channel" ? communityKeys.channelMessages(scope.scopeId) : communityKeys.dmMessages(scope.scopeId) }
function targetKey(key: QueryKey) { return [...key, "reconcile-target"] }
function isWindowKey(key: QueryKey, initialMode?: "newest") {
  const identity = messageWindowIdentity(key)
  return identity !== undefined && (initialMode === undefined || identity.initial.mode === initialMode)
}
function latest(cache: MessageWindowData, includeWatermark = true) { return Math.max(0, ...cache.pages.flatMap((page) => [...page.messages.map((message) => message.seq ?? 0), ...(includeWatermark ? [page.latestSeq ?? 0] : [])])) }
function cursor(cache: MessageWindowData) { return cache.pages.flatMap((page) => page.newestCursor ? [page.newestCursor] : []).sort().at(-1) ?? null }
function mergePendingMessageRefs(pages: readonly MessagesReadPage[]): CommunityMessageRefs | undefined {
  const refPages = pages.flatMap((page) => page.refs ? [page.refs] : [])
  if (refPages.length === 0) return undefined
  const servers = new Map<string, CommunityMessageRefs["servers"][number]>()
  const channels = new Map<string, CommunityMessageRefs["channels"][number]>()
  const resolvedRefs = new Map<string, CommunityMessageRefs["resolvedRefs"][number]>()
  for (const refs of refPages) {
    for (const server of refs.servers) servers.set(server.id, server)
    for (const channel of refs.channels) channels.set(channel.id, channel)
    for (const resolved of refs.resolvedRefs) resolvedRefs.set(resolved.ref, resolved)
  }
  return {
    servers: [...servers.values()],
    channels: [...channels.values()],
    resolvedRefs: [...resolvedRefs.values()],
  }
}

function mergeHistoryBoundary(cache: MessageWindowData, refreshed: MessagesPage): MessageWindowData {
  const boundary = cache.pages.at(-1)
  const cachedHasMoreOlder = boundary?.hasMoreOlder ?? boundary?.hasMore
  const hasMoreOlder = refreshed.hasMoreOlder ?? refreshed.hasMore
  const olderCursor = hasMoreOlder ? refreshed.olderCursor ?? refreshed.cursor : undefined
  if (!boundary || cachedHasMoreOlder === false || hasMoreOlder === undefined || hasMoreOlder && !olderCursor
    || cachedHasMoreOlder === hasMoreOlder && (boundary.olderCursor ?? boundary.cursor) === olderCursor) return cache
  const references = cache.pages.flatMap(page => page.messages)
  if (!references.length) {
    if (refreshed.hasMoreNewer !== false || !Number.isSafeInteger(refreshed.latestSeq)
      || (refreshed.latestSeq ?? -1) < latest(cache)) return cache
  } else {
    if (references.some(message => !Number.isSafeInteger(message.seq))) return cache
    const oldest = references.reduce((first, message) => message.seq! < first.seq! ? message : first)
    if (!refreshed.messages.some(message => message.id === oldest.id && message.seq === oldest.seq)) return cache
  }
  return { ...cache, pages: cache.pages.map((page, index) => index === cache.pages.length - 1
    ? { ...page, hasMoreOlder, olderCursor, cursor: undefined } : page) }
}

function mergeWindow(
  cache: MessageWindowData,
  refreshed: MessagesPage,
  catchUp: MessagesPage[],
  initialMode?: InitialMessageWindow["mode"],
): MessageWindowData {
  if (!cache.pages.length) return cache
  cache = mergeHistoryBoundary(cache, refreshed)
  const mergedIncoming = messageWindowPage({ ...refreshed, messages: [refreshed, ...catchUp].flatMap((page) => page.messages) })
  const incoming = new Map(mergedIncoming.messages.map((message) => [message.id, message]))
  const pages = cache.pages.map((page) => ({ ...page, messages: page.messages.map((message) => { const replacement = incoming.get(message.id); incoming.delete(message.id); return replacement ?? message }) }))
  const newest = catchUp.at(-1) ?? refreshed
  const window = messageWindowPage(newest)
  const hasMoreNewer = newest.hasMoreNewer !== undefined
    ? newest.hasMoreNewer
    : cache.pageParams[0]?.mode === "older" && catchUp.length === 0 && refreshed.latestSeq === undefined
      ? pages[0].hasMoreNewer
      : false
  pages[0] = {
    ...pages[0],
    messages: [...pages[0].messages, ...incoming.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)),
    latestSeq: Math.max(latest(cache), refreshed.latestSeq ?? 0, ...catchUp.map((page) => page.latestSeq ?? 0)),
    hasMoreNewer,
    newerCursor: newest.newerCursor,
    newestCursor: [pages[0].newestCursor, mergedIncoming.newestCursor, window.newestCursor, newest.newerCursor].filter((value): value is string => !!value).sort().at(-1),
  }
  return normalizeLeadingNewestTailParam({ ...cache, pages }, initialMode)
}

function cachedCoverage(queryClient: QueryClient, scopeId: string, cache: MessageWindowData, refreshed: MessagesPage, target: number, tag: string | null) {
  if (tag !== null || !Number.isSafeInteger(target)) return
  const byId = new Map<string, MessageInput>(getCanonicalCommunityMessages(queryClient, scopeId).map(row => [row.id, row]))
  for (const message of refreshed.messages) {
    const parsed = strippedMessageResourceSchema.safeParse(message)
    if (parsed.success && parsed.data.channelId === scopeId) byId.set(message.id, parsed.data)
  }
  const rows = [...byId.values()]
  const combined = mergeWindow(cache, refreshed, [])
  const loaded = [...new Map(combined.pages.flatMap(page => page.messages).map(row => [row.id, row])).values()]
  if (!loaded.length) return
  const references = loaded.map(reference => {
    const row = byId.get(reference.id)
    return row && Number.isSafeInteger(row.seq) && row.seq! >= 0
      && (reference.seq === undefined || row.seq === reference.seq) ? row : undefined
  })
  if (references.some(row => !row)) return
  const first = Math.min(...references.map(row => row!.seq!))
  const required = Math.max(target, ...references.map(row => row!.seq!))
  const bySeq = new Map<number, typeof rows[number] | null>()
  for (const row of rows) {
    if (row.seq === undefined || !Number.isSafeInteger(row.seq) || row.seq < first || row.seq > required) continue
    bySeq.set(row.seq, bySeq.has(row.seq) ? null : row)
  }
  const present = new Set(loaded.map(row => row.id))
  const messages: MessagesPage["messages"] = []
  let nextCursor: string | null = null, covered = first - 1
  for (let seq = first; seq <= required; seq++) {
    const row = bySeq.get(seq)
    if (!row?.createdAt || !Number.isFinite(Date.parse(row.createdAt)) || row.id.includes("|")) break
    const currentCursor = `${row.createdAt}|${row.id}`
    if (nextCursor === null || currentCursor > nextCursor) nextCursor = currentCursor
    covered = seq
    if (!present.has(row.id)) messages.push(row)
  }
  if (!nextCursor) return
  return { cursor: nextCursor, covered, page: {
    messages, latestSeq: Math.max(latest(cache), refreshed.latestSeq ?? 0, covered), hasMoreNewer: covered < required,
    newerCursor: covered < required ? nextCursor : undefined,
  } satisfies MessagesPage }
}

type MessageRepairOwner = { query: Query; signal: AbortSignal; lifetime?: "query" }
type MessageRepairReceipt = {
  token: ReturnType<typeof captureCommunityLiveSnapshotToken>
  window: Query | undefined
  scope: GapRepairScope
  key: QueryKey
  owner?: MessageRepairOwner
}

function repairReceipt(query: Query): MessageRepairReceipt | undefined {
  return query.meta?.communityMessageRepair as MessageRepairReceipt | undefined
}

function assertRepairCurrent(queryClient: QueryClient, receipt: MessageRepairReceipt, signal?: AbortSignal) {
  assertCommunityLiveSnapshotTokenCurrent(queryClient, receipt.token, signal)
  if (!receipt.window || queryClient.getQueryCache().find({ queryKey: receipt.key, exact: true }) !== receipt.window) {
    throw new DOMException("Retired message window", "AbortError")
  }
  if (receipt.window.isActive()) return
  const owner = receipt.owner
  if (!owner || owner.signal.aborted || queryClient.getQueryCache().get(owner.query.queryHash) !== owner.query
    || owner.lifetime !== "query" && !owner.query.isActive() && owner.query.state.fetchStatus === "idle") {
    throw new DOMException("Retired message repair owner", "AbortError")
  }
}

export function isFailedMessageRepair(queryClient: QueryClient, query: Query): boolean {
  const receipt = repairReceipt(query)
  if (!receipt?.window?.isActive() || query.state.status !== "error" || query.state.fetchStatus !== "idle"
    || isAbortError(query.state.error) || query.state.error instanceof CancelledError
    || isConversationAnchorMissingError(query.state.error)) return false
  try { assertRepairCurrent(queryClient, receipt); return true } catch { return false }
}

interface FailedRepairMonitor {
  listeners: Set<() => void>
  repairQueries: Map<string, Query>
  watchedWindowHashes: Set<string>
  hasFailed: boolean
  unsubscribe: (() => void) | null
}
const failedRepairMonitors = new WeakMap<QueryClient, FailedRepairMonitor>()

function recomputeFailedRepairs(queryClient: QueryClient, m: FailedRepairMonitor): boolean {
  m.watchedWindowHashes.clear()
  let failed = false
  for (const query of m.repairQueries.values()) {
    const receipt = repairReceipt(query)
    if (receipt?.window) m.watchedWindowHashes.add(receipt.window.queryHash)
    if (!failed && isFailedMessageRepair(queryClient, query)) failed = true
  }
  const changed = failed !== m.hasFailed
  m.hasFailed = failed
  return changed
}

export function hasFailedMessageRepairs(queryClient: QueryClient): boolean {
  const m = failedRepairMonitors.get(queryClient)
  if (m?.unsubscribe) return m.hasFailed
  return queryClient.getQueryCache().getAll().some((query) => isFailedMessageRepair(queryClient, query))
}

export function subscribeFailedMessageRepairs(queryClient: QueryClient, listener: () => void): () => void {
  let m = failedRepairMonitors.get(queryClient)
  if (!m) {
    m = { listeners: new Set(), repairQueries: new Map(), watchedWindowHashes: new Set(), hasFailed: false, unsubscribe: null }
    failedRepairMonitors.set(queryClient, m)
  }
  m.listeners.add(listener)
  if (m.listeners.size === 1) {
    m.repairQueries.clear()
    for (const query of queryClient.getQueryCache().getAll()) if (repairReceipt(query)) m.repairQueries.set(query.queryHash, query)
    recomputeFailedRepairs(queryClient, m)
    m.unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      const query = event.query
      if (!query) return
      const isRepair = repairReceipt(query) !== undefined || m.repairQueries.has(query.queryHash)
      if (!isRepair) { if (m.repairQueries.size === 0 || !m.watchedWindowHashes.has(query.queryHash)) return }
      else if (event.type === "removed") m.repairQueries.delete(query.queryHash)
      else m.repairQueries.set(query.queryHash, query)
      if (recomputeFailedRepairs(queryClient, m)) for (const cb of m.listeners) cb()
    })
  }
  return () => {
    if (!m.listeners.delete(listener) || m.listeners.size > 0) return
    m.unsubscribe?.(); m.unsubscribe = null; m.repairQueries.clear(); m.watchedWindowHashes.clear(); m.hasFailed = false
  }
}

const activeRepairHashes = new WeakMap<QueryClient, Set<string>>()
const subscribedRepairClients = new WeakSet<QueryClient>()

function syncTrackedRepairQuery(queryClient: QueryClient, query: Query, removed = false) {
  if (removed) {
    const hashes = activeRepairHashes.get(queryClient)
    if (hashes) {
      hashes.delete(query.queryHash)
      if (hashes.size === 0) activeRepairHashes.delete(queryClient)
    }
    return
  }
  if (!repairReceipt(query)) return
  if (query.state.fetchStatus !== "idle") {
    let hashes = activeRepairHashes.get(queryClient)
    if (!hashes) {
      hashes = new Set()
      activeRepairHashes.set(queryClient, hashes)
    }
    hashes.add(query.queryHash)
  } else {
    const hashes = activeRepairHashes.get(queryClient)
    if (hashes) {
      hashes.delete(query.queryHash)
      if (hashes.size === 0) activeRepairHashes.delete(queryClient)
    }
  }
}

function ensureRepairSubscription(queryClient: QueryClient) {
  if (subscribedRepairClients.has(queryClient)) return
  subscribedRepairClients.add(queryClient)
  queryClient.getQueryCache().subscribe((event) => {
    if (!event.query) return
    syncTrackedRepairQuery(queryClient, event.query, event.type === "removed")
  })
}

function trackActiveRepair(queryClient: QueryClient, repairKey: QueryKey) {
  ensureRepairSubscription(queryClient)
  let hashes = activeRepairHashes.get(queryClient)
  if (!hashes) {
    hashes = new Set()
    activeRepairHashes.set(queryClient, hashes)
  }
  hashes.add(hashKey(repairKey))
}

export function cancelMessageRepairs(queryClient: QueryClient, inactiveOnly = false) {
  const hashes = activeRepairHashes.get(queryClient)
  if (!hashes || hashes.size === 0) return Promise.resolve()
  const cache = queryClient.getQueryCache()
  const toCancel: Query[] = []
  for (const hash of hashes) {
    const query = cache.get(hash)
    const receipt = query ? repairReceipt(query) : undefined
    if (!query || !receipt || query.state.fetchStatus === "idle") {
      hashes.delete(hash)
      continue
    }
    if (!inactiveOnly) {
      toCancel.push(query)
      continue
    }
    try { assertRepairCurrent(queryClient, receipt) } catch { toCancel.push(query) }
  }
  if (hashes.size === 0) activeRepairHashes.delete(queryClient)
  if (toCancel.length === 0) return Promise.resolve()
  return Promise.all(toCancel.map((query) => query.cancel())).then(() => undefined)
}

export function retryFailedMessageRepairs(queryClient: QueryClient) {
  return Promise.all(queryClient.getQueryCache().getAll()
    .filter((query) => isFailedMessageRepair(queryClient, query))
    .map((query) => {
      const receipt = repairReceipt(query)!
      return reconcileWindow(queryClient, receipt.scope, receipt.key)
    }))
}

export function messageReconcileOptions(queryClient: QueryClient, scope: GapRepairScope, key: QueryKey, landing?: { page: MessagesReadPage; param: MessagesPageParam }, owner?: MessageRepairOwner, awaitOlder = false) {
  const scopeId = scope.scopeId
  const token = captureCommunityLiveSnapshotToken(queryClient, scopeId), registry = getCommunityDbRegistry(queryClient)
  const channel = registry?.collections.channels.get(scopeId)
  const serverId = scope.kind === "dm" ? null : channel ? channel.serverId : scope.serverId
  const originalQuery = queryClient.getQueryCache().find({ queryKey: key, exact: true })
  const receipt: MessageRepairReceipt = { token, window: originalQuery, scope, key, owner }
  const fetchMeta = originalQuery?.state.fetchStatus === "fetching" ? originalQuery.state.fetchMeta : null
  let pendingDirection = fetchMeta === viewportFillFetchMeta ? undefined : fetchMeta?.fetchMore?.direction
  const isInFlightNewestFetch =
    originalQuery?.state.fetchStatus === "fetching"
    && fetchMeta !== viewportFillFetchMeta
    && !fetchMeta?.fetchMore
    && messageWindowIdentity(key)?.initial.mode === "newest"
  const pendingInFlightPromise = (
    (awaitOlder && fetchMeta !== viewportFillFetchMeta && fetchMeta?.fetchMore?.direction === "forward")
    || isInFlightNewestFetch
  )
    ? originalQuery?.promise
    : undefined
  let paginationReplayed = false
  let landingPage = landing
  let prefetched: { param: MessagesPageParam; page: MessagesReadPage } | undefined
  const repairKey: QueryKey = [...key, "reconcile"]
  trackActiveRepair(queryClient, repairKey)
  return queryOptions({
    queryKey: repairKey, staleTime: 0,
    retry: (failureCount, error) => failureCount < 2 && (error instanceof ConversationReadTimeoutError
      || (error instanceof Error && error.message === NOT_CAUGHT_UP_ERROR)
      || (error instanceof ApiError && [0, 500, 502, 503, 504].includes(error.status))),
    retryDelay: (attempt, error) => error instanceof Error && error.message === NOT_CAUGHT_UP_ERROR
      ? 150 * (attempt + 1)
      : Math.min(1000 * 2 ** attempt, 4000) + Math.floor(Math.random() * 250),
    networkMode: "always",
    meta: { communityMessageRepair: receipt },
    queryFn: async ({ signal }) => {
      const assert = () => assertRepairCurrent(queryClient, receipt, signal)
      try {
        await registry?.ready
        assert()
        const data = originalQuery?.state.data
        if (!isMessageCache(data) || !data.pageParams[0]) return { latestSeq: 0 }
        if (pendingInFlightPromise) {
          let onAbort: (() => void) | undefined
          try {
            await Promise.race([
              pendingInFlightPromise.catch(() => undefined),
              new Promise<void>((resolve) => {
                if (signal.aborted) resolve()
                else {
                  onAbort = () => resolve()
                  signal.addEventListener("abort", onAbort, { once: true })
                }
              }),
            ])
          } finally {
            if (onAbort) signal.removeEventListener("abort", onAbort)
          }
          assert()
          const currentMeta = originalQuery?.state.fetchStatus === "fetching" ? originalQuery.state.fetchMeta : null
          pendingDirection = currentMeta === viewportFillFetchMeta ? undefined : currentMeta?.fetchMore?.direction
        }
        await queryClient.cancelQueries({ queryKey: key, exact: true }, { revert: true, silent: true })
        assert()
        const tag = messageWindowIdentity(key)?.tag ?? null
        const load = async (param: MessagesPageParam) => {
          assert()
          const page = await withConversationReadDeadline(signal, (readSignal) => loadCommunityRequest(
            (o) => webSdk.messages.list<MessagesReadPage>(scopeId, buildMessagesQuery(param, tag), o),
            token, readSignal, assert,
          ))
          assert()
          return page
        }
        const target = () => queryClient.getQueryData<number>(targetKey(key)) ?? 0
        let cached: MessagesPage | undefined
        let cachedCovered = 0
        const published = new Set<MessagesReadPage>()
        const prefetch = async (current: MessageWindowData, refreshed: MessagesReadPage) => {
          if (prefetched) return
          const required = Math.max(refreshed.latestSeq ?? 0, target())
          const coverage = cachedCoverage(queryClient, scopeId, current, refreshed, required, tag)
          cached = coverage?.page
          cachedCovered = coverage?.covered ?? 0
          if (coverage ? coverage.covered >= required : required <= latest(current, false)) return
          if (cached?.messages.length) await publish(refreshed, false)
          const nextCursor = coverage?.cursor ?? cursor(current)
          if (!nextCursor && (refreshed.latestSeq ?? 0) >= target()) return
          const param: MessagesPageParam = nextCursor ? { mode: "since", since: nextCursor } : current.pageParams[0]
          prefetched = { param, page: await load(param) }
          const after = originalQuery?.state.data
          if (isMessageCache(after)) {
            const remaining = cachedCoverage(queryClient, scopeId, after, {
              ...prefetched.page, messages: [...refreshed.messages, ...prefetched.page.messages],
            }, Math.max(required, target(), prefetched.page.latestSeq ?? 0), tag)
            if (remaining) { cached = remaining.page; cachedCovered = remaining.covered }
          }
        }
        const publish = async (refreshed: MessagesReadPage, isFinal = true) => {
          assert()
          const fetchedEnd = Math.max(0, ...(prefetched?.page.messages.map(message => message.seq ?? 0) ?? []))
          const catchUp = cached && prefetched && cachedCovered >= fetchedEnd
            ? [prefetched.page, cached] : [...(cached ? [cached] : []), ...(prefetched ? [prefetched.page] : [])]
          const pending = [refreshed, ...(prefetched ? [prefetched.page] : [])].filter(page => !published.has(page))
          if (pending.length) {
            const pendingMessages = pending.flatMap(page => page.messages)
            await publishCommunityMessages(queryClient, { channelId: scopeId, messages: pendingMessages, relatedMessages: pending.flatMap(page => page.relatedMessages ?? []), profiles: [...new Map(pending.flatMap(page => page.profiles).map(profile => [profile.id, profile])).values()], refs: mergePendingMessageRefs(pending), proof: { token, signal } })
            observeDesktopOnboardingSetupReplies(scopeId, pendingMessages)
            for (const page of pending) published.add(page)
          }
          const initialMode = messageWindowIdentity(key)?.initial.mode
          let refreshedMinSeq: number | null = null
          let refreshedMaxSeq: number | null = null
          for (const m of refreshed.messages) {
            if (typeof m.seq !== "number" || !Number.isSafeInteger(m.seq)) continue
            if (refreshedMinSeq === null || m.seq < refreshedMinSeq) refreshedMinSeq = m.seq
            if (refreshedMaxSeq === null || m.seq > refreshedMaxSeq) refreshedMaxSeq = m.seq
          }
          const curData = originalQuery?.state.data
          const hasUnbridgedGap = tag === null && refreshedMinSeq !== null && refreshedMaxSeq !== null && (cached
            ? cached.hasMoreNewer === true && refreshedMaxSeq > cachedCovered
            : (() => {
                const end = Math.max(isMessageCache(curData) ? latest(curData, false) : 0, fetchedEnd)
                return end > 0 && refreshedMinSeq > end + 1
              })())
          if (hasUnbridgedGap) {
            if (isFinal && initialMode === "newest" && refreshed.hasMoreNewer === false && !isMessageWindowRetained(queryClient, key)) {
              queryClient.setQueryData<MessageWindowData>(key, (cache) => (
                isMessageCache(cache) ? { pages: [messageWindowPage(refreshed)], pageParams: [{ mode: "newest" }] } : cache
              ))
              return
            }
            const contiguousPrefetched = prefetched
              ? (cached
                  ? { ...prefetched.page, messages: prefetched.page.messages.filter((m) => typeof m.seq === "number" && m.seq <= cachedCovered) }
                  : prefetched.page)
              : undefined
            const contiguousCatchUp = [
              ...(contiguousPrefetched ? [contiguousPrefetched] : []),
              ...(cached ? [cached] : []),
            ]
            const watermarkOnly: MessagesPage = { ...refreshed, messages: [] }
            queryClient.setQueryData<MessageWindowData>(key, (cache) => isMessageCache(cache) ? mergeWindow(cache, watermarkOnly, contiguousCatchUp, initialMode) : cache)
            return
          }
          queryClient.setQueryData<MessageWindowData>(key, (cache) => isMessageCache(cache) ? mergeWindow(cache, refreshed, catchUp, initialMode) : cache)
        }
        const current = originalQuery?.state.data
        if (!isMessageCache(current) || !current.pageParams[0]) return { latestSeq: 0 }
        if (!landingPage || hashKey([landingPage.param]) !== hashKey([current.pageParams[0]])) {
          landingPage = { param: current.pageParams[0], page: await load(current.pageParams[0]) }
        }
        const refreshed = landingPage.page
        if (!isMessageCache(originalQuery?.state.data)) return { latestSeq: 0 }
        await prefetch(current, refreshed)
        await publish(refreshed)
        if (pendingDirection && !paginationReplayed) {
          paginationReplayed = true
          await originalQuery?.fetch(undefined, { meta: { fetchMore: { direction: pendingDirection } } })
          assert()
        }
        const afterPagination = originalQuery?.state.data
        if (!prefetched && isMessageCache(afterPagination) && target() > latest(afterPagination, false)) {
          await prefetch(afterPagination, refreshed)
          await publish(refreshed)
        }
        assert()
        const latestSeq = Math.max(refreshed.latestSeq ?? 0, prefetched?.page.latestSeq ?? 0, cachedCovered)
        if (latestSeq < target() && !(prefetched?.page.hasMoreNewer && prefetched.page.newerCursor)) {
          landingPage = undefined
          prefetched = undefined
          throw new Error(NOT_CAUGHT_UP_ERROR)
        }
        return { latestSeq }
      } catch (error) {
        assert()
        if (!(error instanceof ApiError) || (error.status !== 403 && error.status !== 404) || isConversationAnchorMissingError(error)) throw error
        if (registry) await completeCommunityPublication(registry, () => retireCommunityChannelReading(registry, scopeId, {
          reason: "read-denied", serverId,
          preserveQuery: queryClient.getQueryCache().find({ queryKey: [...key, "reconcile"], exact: true }),
        }))
        return { latestSeq: 0 }
      }
    },
  })
}

export async function reconcileWindow(
  queryClient: QueryClient,
  scope: GapRepairScope,
  key: QueryKey,
  target = 0,
  landing?: { page: MessagesReadPage; param: MessagesPageParam },
  owner?: MessageRepairOwner,
  awaitOlder = false,
  forceFresh = false,
): Promise<void> {
  const query = queryClient.getQueryCache().find({ queryKey: key, exact: true })
  if (!query) return
  const preservedTarget = Math.max(target, queryClient.getQueryData<number>(targetKey(key)) ?? 0)
  queryClient.setQueryData<number>(targetKey(key), (current) => Math.max(current ?? 0, preservedTarget))
  if (!isMessageCache(query.state.data)) {
    const wasFetching = query.state.fetchStatus === "fetching"
    await query.fetch().catch((error: unknown) => {
      if (!forceFresh || !wasFetching) throw error
    })
    if (!forceFresh || !wasFetching) return
    if (queryClient.getQueryCache().find({ queryKey: key, exact: true }) !== query || !query.isActive()) return
    if (!isMessageCache(query.state.data)) {
      await query.fetch()
      return
    }
  }
  const repairKey = [...key, "reconcile"]
  const repair = queryClient.getQueryCache().find({ queryKey: repairKey, exact: true })
  const receipt = repair && repairReceipt(repair)
  if (receipt) {
    let current = receipt.window === query
    try {
      assertRepairCurrent(queryClient, receipt)
    } catch {
      current = false
    }
    if (!current) {
      queryClient.removeQueries({ queryKey: repairKey, exact: true })
    } else if (repair.state.fetchStatus !== "idle" && repair.promise) {
      if (!forceFresh) {
        try {
          await repair.promise
        } catch (error: unknown) {
          if (!isAbortError(error) && !(error instanceof CancelledError)) throw error
        }
        return
      }
      const targetBeforeCancel = Math.max(preservedTarget, queryClient.getQueryData<number>(targetKey(key)) ?? 0)
      await repair.cancel()
      if (
        queryClient.getQueryCache().find({ queryKey: key, exact: true }) !== query
        || !query.isActive()
        || !isMessageCache(query.state.data)
      ) {
        return
      }
      queryClient.setQueryData<number>(targetKey(key), (current) => Math.max(current ?? 0, targetBeforeCancel))
    }
  }
  const options = messageReconcileOptions(queryClient, scope, key, landing, owner, awaitOlder)
  const cancelRetiredOwner = () => {
    const current = queryClient.getQueryCache().find({ queryKey: repairKey, exact: true })
    if (current?.meta?.communityMessageRepair === options.meta?.communityMessageRepair && !query.isActive()) {
      void queryClient.cancelQueries({ queryKey: repairKey, exact: true })
    }
  }
  owner?.signal.addEventListener("abort", cancelRetiredOwner, { once: true })
  const unsubscribe = owner?.lifetime === "query"
    ? queryClient.getQueryCache().subscribe(event => {
        if (event.type === "removed" && event.query === owner.query) cancelRetiredOwner()
      })
    : undefined
  try {
    await queryClient.query({ ...options, select: undefined })
  } catch (error: unknown) {
    if (!isAbortError(error) && !(error instanceof CancelledError)) throw error
  } finally {
    owner?.signal.removeEventListener("abort", cancelRetiredOwner)
    unsubscribe?.()
    const current = queryClient.getQueryCache().find({ queryKey: repairKey, exact: true })
    if (current?.meta?.communityMessageRepair === options.meta?.communityMessageRepair && current?.state.status !== "error") {
      queryClient.removeQueries({ queryKey: targetKey(key), exact: true })
    }
  }
}

export function reconcileConversationLanding(queryClient: QueryClient, scope: GapRepairScope, key: QueryKey, page: MessagesReadPage, param: MessagesPageParam, owner: MessageRepairOwner) {
  const data = queryClient.getQueryData(key)
  const highWater = page.latestSeq ?? 0
  if (!isMessageCache(data)) return Promise.resolve()
  const ids = new Set(data.pages.flatMap(part => part.messages.map(message => message.id)))
  const canonicalMessages = getCommunityDbRegistry(queryClient)?.collections.messages
  const deletedStateMatches = page.messages.every((message) => (
    Boolean(canonicalMessages?.get(message.id)?.deletedAt) === Boolean(message.deletedAt)
  ))
  if (
    highWater <= latest(data, false)
    && deletedStateMatches
    && page.messages.every(message => ids.has(message.id))
    && data.pages[0]?.hasMoreNewer === page.hasMoreNewer
    && mergeHistoryBoundary(data, page) === data
  ) return Promise.resolve()
  return reconcileWindow(queryClient, scope, key, highWater, { page, param }, owner)
}

function hasPendingConversationEntry(queryClient: QueryClient, scopeId: string) {
  return queryClient.getQueryCache()
    .findAll({ queryKey: communityKeys.conversationEntries(scopeId), type: "active" })
    .some((query) => query.state.fetchStatus === "fetching")
}

function reconcile(queryClient: QueryClient, scope: GapRepairScope, target = 0, initialMode?: "newest", forceFresh = false) {
  const pendingEntry = initialMode === "newest" && hasPendingConversationEntry(queryClient, scope.scopeId)
  const queries = queryClient.getQueryCache().findAll({ queryKey: messagesKey(scope), type: "active" }).filter((query) => (
    isWindowKey(query.queryKey, initialMode)
    && !(pendingEntry && isMessageCache(query.state.data) && query.state.data.pages[0]?.hasMoreNewer === true)
  ))
  return Promise.all(queries.map(query => reconcileWindow(queryClient, scope, query.queryKey, target, undefined, undefined, initialMode === "newest", forceFresh))).then(() => undefined)
}

export function scheduleFocusedMessageGapRepair(queryClient: QueryClient, scope: GapRepairScope, incomingSeq: number): Promise<void> | null {
  const queries = queryClient.getQueryCache().findAll({ queryKey: messagesKey(scope), type: "active" }).filter((query) => isWindowKey(query.queryKey))
  const windowSeq = Math.max(0, ...queries.flatMap((query) => isMessageCache(query.state.data) ? [latest(query.state.data, false)] : []))
  const ids = getCommunityRuntime(queryClient).messageStream.get().entries.get(messageScopeKey({ kind: scope.kind, id: scope.scopeId }))?.state.liveIds ?? []
  const messages = getCommunityDbRegistry(queryClient)?.collections.messages
  const known = Math.max(windowSeq, ...ids.map((id) => messages?.get(id)?.seq ?? 0), 0)
  return incomingSeq > known + 1 ? reconcile(queryClient, scope, incomingSeq).catch(() => undefined) : null
}

export function appendContiguousTailMessageToWindow(
  queryClient: QueryClient,
  channelId: string,
  message: CanonicalMessage,
): boolean {
  const registry = getCommunityDbRegistry(queryClient)
  const accountId = registry?.accountId
  const viewer = registry?.sessionViewer()
  if (
    !registry
    || !accountId
    || (viewer !== undefined && viewer !== accountId)
    || registry.runtime.ws.get().profileViewerId !== accountId
    || !registry.runtime.lifecycle.get().active
  ) {
    return false
  }
  if (
    message.channelId !== channelId
    || typeof message.id !== "string"
    || !message.id
    || message.id.includes("|")
    || typeof message.seq !== "number"
    || !Number.isSafeInteger(message.seq)
    || message.seq <= 0
    || typeof message.createdAt !== "string"
    || !Number.isFinite(Date.parse(message.createdAt))
  ) {
    return false
  }
  const readChannel = (id: string) => (
    registry.collections.channels.status === "ready"
      ? registry.collections.channels.get(id)
      : readCommunityCollectionRow(registry, "channels", id)
  )
  const readMembership = (id: string) => (
    registry.collections.channelMemberships.status === "ready"
      ? registry.collections.channelMemberships.get(id)
      : readCommunityCollectionRow(registry, "channelMemberships", id)
  )
  const readMessage = (id: string) => (
    registry.collections.messages.status === "ready"
      ? registry.collections.messages.get(id)
      : readCommunityCollectionRow(registry, "messages", id)
  )
  const channel = readChannel(channelId)
  if (!channel || channel.pending || channel.type === "forum" || channel.archived && !verifiedArchivedForumEntry(queryClient, channel)) {
    return false
  }
  const parent = channel.parentChannelId ? readChannel(channel.parentChannelId) : undefined
  if (channel.type !== "thread" && channel.parentChannelId) {
    return false
  }
  if (
    channel.type === "thread"
    && (
      !parent
      || parent.pending
      || parent.archived
      || parent.serverId !== channel.serverId
      || (channel.serverId === null
        ? parent.type !== "group_dm"
        : (parent.type !== "text" && parent.type !== "forum"))
      || !channel.parentMessageId
    )
  ) {
    return false
  }
  if (
    registry.runtime.ws.actions.isChannelAccessRevoked(
      channel.id,
      channel.serverId,
      channel.parentChannelId ?? undefined,
    )
  ) {
    return false
  }
  const hasAccess = (id: string) => (
    readMembership(channelMembershipKey(id, accountId, "access")) !== undefined
  )
  if (!hasAccess(channel.id) || (parent && !hasAccess(parent.id))) {
    return false
  }
  const canonical = readMessage(message.id)
  if (!canonical || canonical.channelId !== channelId || canonical.seq !== message.seq) {
    return false
  }
  const requiredRows: typeof canonical[] = [canonical]
  if (canonical.replyTo && !canonical.replyTo.deleted && canonical.replyToId) {
    const replyTarget = readMessage(canonical.replyToId)
    if (!replyTarget || replyTarget.channelId !== channelId) {
      return false
    }
    requiredRows.push(replyTarget)
  }
  if (!getCanonicalCommunityMessageResources(queryClient, requiredRows)) {
    return false
  }
  const key = communityKeys.channelMessagesWindow(channelId, { mode: "newest" }, null)
  const existing = queryClient.getQueryData<MessageWindowData>(key)
  if (
    !isMessageCache(existing)
    || existing.pages.length === 0
    || existing.pages.length !== existing.pageParams.length
    || existing.pageParams[0]?.mode !== "newest"
    || existing.pages[0]!.hasMoreNewer !== false
  ) {
    return false
  }
  let appended = false
  queryClient.setQueryData<MessageWindowData>(key, (cache) => {
    if (
      !isMessageCache(cache)
      || cache.pages.length === 0
      || cache.pages.length !== cache.pageParams.length
      || cache.pageParams[0]?.mode !== "newest"
      || cache.pages[0]!.hasMoreNewer !== false
    ) {
      return cache
    }
    if (cache.pages.some((page) => page.messages.some((ref) => ref.id === message.id || ref.seq === message.seq))) {
      return cache
    }
    const hasCachedMessages = cache.pages.some((page) => page.messages.length > 0)
    const expectedSeq = (hasCachedMessages ? latest(cache, false) : latest(cache, true)) + 1
    if (message.seq !== expectedSeq) {
      return cache
    }
    const firstPage = cache.pages[0]!
    const nextCursor = `${message.createdAt}|${message.id}`
    const newestCursor = [firstPage.newestCursor, nextCursor]
      .filter((value): value is string => !!value)
      .sort()
      .at(-1)
    const nextFirstPage: MessagesWindowPage = {
      ...firstPage,
      messages: [...firstPage.messages, { id: message.id, seq: message.seq }],
      latestSeq: Math.max(firstPage.latestSeq ?? 0, message.seq),
      hasMoreNewer: false,
      ...(newestCursor ? { newestCursor } : {}),
    }
    appended = true
    return {
      ...cache,
      pages: [nextFirstPage, ...cache.pages.slice(1)],
    }
  })
  return appended
}

export function mergeContiguousTailMessagesIntoPage(
  queryClient: QueryClient,
  channelId: string,
  page: MessagesWindowPage,
): MessagesWindowPage {
  if (page.hasMoreNewer !== false) return page
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry || !registry.runtime.lifecycle.get().active) return page
  const hasPageMessages = page.messages.length > 0
  let contiguousSeq = hasPageMessages
    ? Math.max(0, ...page.messages.map((message) => message.seq ?? 0))
    : (page.latestSeq ?? 0)
  const existingIds = new Set(page.messages.map((message) => message.id))
  const existingSeqs = new Set(
    page.messages.flatMap((message) => (typeof message.seq === "number" ? [message.seq] : [])),
  )
  const canonicalRows = getCanonicalCommunityMessages(queryClient, channelId)
  const bySeq = new Map<number, (typeof canonicalRows)[number] | null>()
  for (const row of canonicalRows) {
    if (
      row.channelId !== channelId
      || typeof row.id !== "string"
      || !row.id
      || row.id.includes("|")
      || typeof row.seq !== "number"
      || !Number.isSafeInteger(row.seq)
      || row.seq <= contiguousSeq
      || typeof row.createdAt !== "string"
      || !Number.isFinite(Date.parse(row.createdAt))
    ) {
      continue
    }
    bySeq.set(row.seq, bySeq.has(row.seq) ? null : row)
  }
  if (bySeq.size === 0) return page
  const readMessage = (id: string) => (
    registry.collections.messages.status === "ready"
      ? registry.collections.messages.get(id)
      : readCommunityCollectionRow(registry, "messages", id)
  )
  const appendedRefs: MessagesWindowPage["messages"] = []
  let newestCursor = page.newestCursor
  while (true) {
    const nextRow = bySeq.get(contiguousSeq + 1)
    if (!nextRow) break
    if (existingIds.has(nextRow.id) || existingSeqs.has(nextRow.seq)) {
      contiguousSeq = nextRow.seq
      continue
    }
    const requiredRows: (typeof nextRow)[] = [nextRow]
    if (nextRow.replyTo && !nextRow.replyTo.deleted && nextRow.replyToId) {
      const replyTarget = readMessage(nextRow.replyToId)
      if (!replyTarget || replyTarget.channelId !== channelId) break
      requiredRows.push(replyTarget)
    }
    if (!getCanonicalCommunityMessageResources(queryClient, requiredRows)) break
    appendedRefs.push({ id: nextRow.id, seq: nextRow.seq })
    existingIds.add(nextRow.id)
    existingSeqs.add(nextRow.seq)
    const rowCursor = `${nextRow.createdAt}|${nextRow.id}`
    if (!newestCursor || rowCursor > newestCursor) newestCursor = rowCursor
    contiguousSeq = nextRow.seq
  }
  if (appendedRefs.length === 0) return page
  return {
    ...page,
    messages: [...page.messages, ...appendedRefs],
    latestSeq: Math.max(page.latestSeq ?? 0, contiguousSeq),
    hasMoreNewer: false,
    ...(newestCursor ? { newestCursor } : {}),
  }
}

export function reconcileFocusedMessageQueries(queryClient: QueryClient, kind: "channel" | "dm", scopeId: string, serverId?: string, initialMode?: "newest", forceFresh = false): Promise<void> {
  return reconcile(queryClient, { kind, scopeId, serverId }, 0, initialMode, forceFresh)
}
