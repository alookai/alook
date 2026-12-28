import type { InitialMessageWindow, MessageWindowData } from "./message-window-contract"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { hashKey, infiniteQueryOptions, type QueryClient, type QueryKey } from "@tanstack/react-query"
import type { CommunityMessageSurfaceReceipt } from "@alook/shared"
import type { MessagesListQuery } from "@alook/sdk"
import { webSdk } from "@/lib/alook-sdk"
import { loadCommunityRequest } from "../account-cache-lifecycle"
import { captureCommunityLiveSnapshotToken, publishCommunityMessages } from "@/lib/community-db/sync"
import { observeDesktopOnboardingSetupReplyMessages } from "@/lib/community/desktop-onboarding"
import { communityKeys } from "@/lib/query-keys"
import { messageWindowPage, type MessagesReadPage as WireMessagesPage, type MessagesWindowPage as MessagesPage, type MessagesPageParam } from "../models/message"
import { conversationReadRetryPolicy, withConversationReadDeadline } from "../navigation/conversation-read"

type MessagesTransportPage = WireMessagesPage & {
  surfaceReceipt?: CommunityMessageSurfaceReceipt
}

export type MessagesTransportOptions = {
  queryClient?: QueryClient
  analyticsSurface?: string
}

export function buildMessagesQuery(
  pageParam: MessagesPageParam,
  tag?: string | null,
): MessagesListQuery {
  const query: MessagesListQuery = {}
  if (tag) query.tag = tag
  if (pageParam.mode === "older") query.cursor = pageParam.cursor
  else if (pageParam.mode === "newer") query.since = pageParam.cursor
  else if (pageParam.mode === "since") query.since = pageParam.since
  else if (pageParam.mode === "anchor") query.anchor = pageParam.anchor
  else if (pageParam.mode === "anchorSeq") query.anchorSeq = pageParam.anchorSeq
  query.includeRefs = "1"
  return query
}

async function fetchMessagesTransport(
  channelId: string,
  pageParam: MessagesPageParam,
  tag: string | null | undefined,
  signal: AbortSignal | undefined,
  token: ReturnType<typeof captureCommunityLiveSnapshotToken>,
  analyticsSurface?: string,
): Promise<WireMessagesPage> {
  const query = buildMessagesQuery(pageParam, tag)
  const surface = analyticsSurface ?? (pageParam.mode === "anchorSeq" ? "anchor_seq" : pageParam.mode)
  const transport = await measureAnalyticsOperation(
    "conversation.load",
    () => withConversationReadDeadline(
      signal,
      (readSignal) => loadCommunityRequest(
        (origin) => webSdk.messages.list<MessagesTransportPage>(channelId, query, origin),
        token,
        readSignal,
      ),
    ),
    { surface },
  )
  const { surfaceReceipt: _surfaceReceipt, ...page } = transport
  return page
}

export const channelMessagesQueryFn =
  (channelId: string, tag?: string | null, options?: MessagesTransportOptions) =>
  async ({
    pageParam,
    signal,
    client,
  }: {
    pageParam: MessagesPageParam
    signal?: AbortSignal
    client?: QueryClient
  }): Promise<MessagesPage> => {
    const originalClient = options?.queryClient ?? client
    if (!originalClient) throw new DOMException("Missing message query owner", "AbortError")
    const publicationToken = captureCommunityLiveSnapshotToken(originalClient, channelId)
    const page = await fetchMessagesTransport(
      channelId,
      pageParam,
      tag,
      signal,
      publicationToken,
      options?.analyticsSurface,
    )
    await publishCommunityMessages(originalClient, {
      channelId,
      messages: page.messages,
      relatedMessages: page.relatedMessages,
      profiles: page.profiles,
      refs: page.refs,
      proof: { token: publicationToken, signal },
    })
    observeDesktopOnboardingSetupReplyMessages(channelId, page.messages)
    return messageWindowPage(page)
  }

export { messageWindowIdentity, type InitialMessageWindow, type MessageWindowData } from "./message-window-contract"

export const MAX_MESSAGE_WINDOW_PAGES = 8

export const viewportFillFetchMeta = { fetchMore: { direction: "forward" } } as const

export function freshMessageWindowQueryKey(queryKey: QueryKey): QueryKey {
  return [...queryKey, "fresh"]
}

export function pageCoversNewestTail(
  page: MessagesPage | undefined,
  pageParam: MessagesPageParam | undefined,
): boolean {
  return !!page && page.hasMoreNewer === false && !pageHasEvictedNewer(page, pageParam)
}

export function normalizeLeadingNewestTailParam(
  data: MessageWindowData,
  initialMode?: InitialMessageWindow["mode"],
): MessageWindowData {
  const firstPage = data.pages[0]
  const firstParam = data.pageParams[0]
  if (
    initialMode !== "newest"
    || !firstPage
    || data.pages.length !== data.pageParams.length
    || !pageCoversNewestTail(firstPage, firstParam)
    || (firstParam?.mode !== "older" && firstParam?.mode !== "newer")
  ) {
    return data
  }
  const newestIdx = data.pageParams.findIndex((param) => param.mode === "newest")
  if (newestIdx === -1) {
    return {
      ...data,
      pageParams: [{ mode: "newest" }, ...data.pageParams.slice(1)],
    }
  }
  if (newestIdx === 0 || !data.pageParams.slice(0, newestIdx).every((param) => param.mode === "newer")) {
    return data
  }
  const leading = data.pages.slice(0, newestIdx + 1)
  const base = leading[newestIdx]!
  const byId = new Map<string, MessagesPage["messages"][number]>()
  for (let i = leading.length - 1; i >= 0; i -= 1) {
    for (const message of leading[i]!.messages) byId.set(message.id, message)
  }
  const messages = [...byId.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  const newestCursor = leading.map((page) => page.newestCursor).filter((value): value is string => !!value).sort().at(-1)
  const merged: MessagesPage = {
    ...base,
    messages,
    latestSeq: Math.max(...leading.map((page) => page.latestSeq ?? 0), ...messages.map((message) => message.seq ?? 0)),
    hasMoreNewer: false,
    newerCursor: undefined,
    ...(newestCursor ? { newestCursor } : {}),
  }
  return {
    ...data,
    pages: [merged, ...data.pages.slice(newestIdx + 1)],
    pageParams: [{ mode: "newest" }, ...data.pageParams.slice(newestIdx + 1)],
  }
}

export async function fetchFreshMessageWindowPage(
  client: QueryClient,
  channelId: string,
  initial: InitialMessageWindow,
  tag?: string | null,
  transport?: MessagesTransportOptions,
): Promise<MessagesPage> {
  const options = messageWindowOptions(client, channelId, initial, tag, transport)
  const freshKey = freshMessageWindowQueryKey(options.queryKey)
  const loadPage = channelMessagesQueryFn(channelId, tag, { ...transport, queryClient: client })
  try {
    return await client.query<MessagesPage, Error>({
      queryKey: freshKey,
      queryFn: ({ signal }) => loadPage({ pageParam: initial, signal, client }),
      staleTime: 0,
      gcTime: 0,
      retry: options.retry,
      networkMode: "always",
    })
  } finally {
    const query = client.getQueryCache().find({ queryKey: freshKey, exact: true })
    if (query && query.state.fetchStatus === "idle") {
      client.removeQueries({ queryKey: freshKey, exact: true })
    }
  }
}

export function pageHasEvictedNewer(page: MessagesPage, pageParam: MessagesPageParam | undefined): boolean {
  if (pageParam?.mode !== "older" || !page.newestCursor) return false
  if (page.hasMoreNewer !== false) return true
  const maxPageSeq = page.messages.reduce((max, message) => (
    message.seq !== undefined && message.seq > max ? message.seq : max
  ), 0)
  return typeof page.latestSeq === "number" && page.latestSeq > maxPageSeq
}

export function messagePageForReading(data: MessageWindowData, messageId: string, preferred?: string): string | undefined {
  const existing = data.pageParams.findIndex(param => hashKey([param]) === preferred)
  const index = existing >= 0 && data.pages[existing]?.messages.some(message => message.id === messageId)
    ? existing : data.pages.findIndex(page => page.messages.some(message => message.id === messageId))
  const param = data.pageParams[index]
  return param ? hashKey([param]) : undefined
}

export function messagePageNeighbors(data: MessageWindowData, page: string, bottomPage?: string) {
  const index = data.pageParams.findIndex(param => hashKey([param]) === page)
  const current = data.pages[index]
  if (!current) return { older: false, newer: false }
  const bottomIndex = bottomPage
    ? data.pageParams.findIndex(param => hashKey([param]) === bottomPage)
    : index
  const effectiveBottomIndex = bottomIndex >= 0 ? bottomIndex : index
  const oldest = data.pages[data.pages.length - 1]
  const newest = data.pages[0]
  const firstParam = data.pageParams[0]
  const canLoadOlder = !!oldest && !!(oldest.hasMoreOlder ?? oldest.hasMore) && !!(oldest.olderCursor ?? oldest.cursor)
  const canLoadNewer = !!newest && (!!(newest.hasMoreNewer && newest.newerCursor) || pageHasEvictedNewer(newest, firstParam))
  return {
    older: canLoadOlder && index === data.pages.length - 1,
    newer: canLoadNewer && effectiveBottomIndex === 0,
  }
}


export function messageWindowNewestSeq(
  first: MessageWindowData["pages"][number] | undefined,
  canonical?: { get(id: string): { seq?: number | null } | undefined },
): number {
  if (!first) return 0
  const newerId = first.hasMoreNewer ? first.newerCursor?.split("|").at(-1) : undefined
  if (newerId) {
    return first.messages.find((message) => message.id === newerId)?.seq
      ?? canonical?.get(newerId)?.seq
      ?? 0
  }
  return first.messages.reduce(
    (latest, message) => Math.max(latest, message.seq ?? canonical?.get(message.id)?.seq ?? 0),
    first.hasMoreNewer ? 0 : first.latestSeq ?? 0,
  )
}

export function messageWindowOptions(
  client: QueryClient,
  channelId: string,
  initial: InitialMessageWindow,
  tag?: string | null,
  transport?: MessagesTransportOptions,
) {
  const queryKey = communityKeys.channelMessagesWindow(channelId, initial, tag)
  return infiniteQueryOptions<MessagesPage, Error, MessageWindowData, QueryKey, MessagesPageParam>({
    queryKey,
    queryFn: channelMessagesQueryFn(channelId, tag, { ...transport, queryClient: client }),
    initialPageParam: initial,
    maxPages: MAX_MESSAGE_WINDOW_PAGES,
    getNextPageParam: (last) => {
      const cursor = last.olderCursor ?? last.cursor
      return (last.hasMoreOlder ?? last.hasMore) && cursor ? { mode: "older", cursor } : undefined
    },
    getPreviousPageParam: (first, _allPages, firstPageParam) => {
      if (first.hasMoreNewer && first.newerCursor) return { mode: "newer", cursor: first.newerCursor }
      if (pageHasEvictedNewer(first, firstPageParam)) return { mode: "newer", cursor: first.newestCursor! }
      return undefined
    },
    staleTime: 5_000,
    refetchOnReconnect: false,
    refetchOnMount: false,
    retry: conversationReadRetryPolicy(client.defaultQueryOptions({ queryKey }).retry),
    networkMode: "always",
  })
}
