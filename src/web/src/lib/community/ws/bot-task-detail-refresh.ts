import type { InfiniteData, QueryClient } from "@tanstack/react-query"
import type { CommunityMessageAttachment, CommunityMessageResource } from "@alook/shared"
import { BOT_STEER_ACK_EVENT } from "@alook/shared/analytics"
import {
  isAnalyticsTimerFetchReady,
  markAnalyticsTimerPhase,
  measureAnalyticsOperation,
  peekAnalyticsTimerToken,
} from "@/lib/analytics-foundation"
import { notifyAnalyticsTimerFetchReady } from "@/lib/analytics-timer-signals"
import { webSdk } from "@/lib/alook-sdk"
import { ApiError, CommunityResourceError } from "@/lib/errors"
import { projectMessageRichContent } from "@/lib/community/messages/message-wire"
import type { BotTaskDetailResponse, TaskDetailMsg } from "@/lib/community/models/bot-task"
import { communityKeys } from "@/lib/query-keys"

type RawTaskDetailMessage = Omit<TaskDetailMsg, "attachments" | "embeds" | "type"> & {
  type?: string
  attachments?: readonly (CommunityMessageAttachment | NonNullable<TaskDetailMsg["attachments"]>[number])[]
  embeds?: unknown[]
}

type DetailCursor = {
  createdAt: string
  id: string
}

type RefreshSlot = {
  timer?: ReturnType<typeof setTimeout>
  delayMs?: number
  controller?: AbortController
  pending: boolean
  allowNotFoundRecovery?: boolean
  steerAck?: boolean
}

const steerAckRefreshingIds = new Set<string>()

export function isBotTaskDetailNotFoundError(err: unknown): boolean {
  if (err instanceof ApiError || err instanceof CommunityResourceError) return err.status === 404
  return typeof err === "object" && err !== null && (err as { status?: unknown }).status === 404
}

export function isBotTaskDetailQueryNotFound(
  query: { state: { status: string; error: unknown } } | undefined,
): boolean {
  return Boolean(query && query.state.status === "error" && isBotTaskDetailNotFoundError(query.state.error))
}

function normalizeTaskDetailMessage(raw: RawTaskDetailMessage | null | undefined): TaskDetailMsg {
  if (!raw) return raw as unknown as TaskDetailMsg
  const type = (!raw.type || raw.type === "default" ? "chat" : raw.type) as TaskDetailMsg["type"]
  const hasWireAttachments = Boolean(raw.attachments?.some((att) => !("kind" in att)))
  const hasEmbeds = Array.isArray(raw.embeds) && raw.embeds.length > 0
  if (!hasWireAttachments && !hasEmbeds) {
    return { ...(raw as TaskDetailMsg), type }
  }
  const { attachments: projectedAttachments, ...projectedRest } = projectMessageRichContent({
    attachments: hasWireAttachments ? (raw.attachments as CommunityMessageResource["attachments"]) : [],
    ...(hasEmbeds ? { embeds: raw.embeds as CommunityMessageResource["embeds"] } : {}),
  })
  const { embeds: _rawEmbeds, attachments: _rawAttachments, ...rest } = raw
  return {
    ...(rest as TaskDetailMsg),
    type,
    ...(hasWireAttachments
      ? { attachments: projectedAttachments }
      : raw.attachments
        ? { attachments: raw.attachments as TaskDetailMsg["attachments"] }
        : {}),
    ...projectedRest,
  }
}

export type BotTaskDetailLoadSurface = "initial" | "older" | "refresh"

export async function fetchBotTaskDetailPage(
  messageId: string,
  pageParam: string | null,
  signal?: AbortSignal,
  surface?: BotTaskDetailLoadSurface,
): Promise<BotTaskDetailResponse> {
  const resolvedSurface = surface ?? (pageParam ? "older" : "initial")
  const runRequest = () =>
    webSdk.bots.getTaskDetail<Omit<BotTaskDetailResponse, "sourceMessage" | "replies"> & {
      sourceMessage: RawTaskDetailMessage
      replies: RawTaskDetailMessage[]
    }>(messageId, { before: pageParam }, { signal })
  const openTimerToken = resolvedSurface === "initial"
    ? peekAnalyticsTimerToken("task_detail.load", messageId)
    : 0
  let data: Awaited<ReturnType<typeof runRequest>>
  if (openTimerToken > 0) {
    markAnalyticsTimerPhase("task_detail.load", "fetch_start", messageId)
    data = await runRequest()
    if (peekAnalyticsTimerToken("task_detail.load", messageId) === openTimerToken) {
      markAnalyticsTimerPhase("task_detail.load", "fetch_ready", messageId)
    }
  } else {
    data = await measureAnalyticsOperation("task_detail.load", runRequest, { surface: resolvedSurface })
  }
  if (!pageParam && steerAckRefreshingIds.delete(messageId)) {
    markAnalyticsTimerPhase(BOT_STEER_ACK_EVENT, "fetch_ready", messageId)
  }
  return {
    ...data,
    sourceMessage: normalizeTaskDetailMessage(data.sourceMessage),
    replies: data.replies.map(normalizeTaskDetailMessage),
  }
}

function parseCursor(raw: string | null | undefined): DetailCursor | null {
  if (!raw) return null
  const idx = raw.indexOf("|")
  if (idx <= 0 || idx === raw.length - 1) return null
  return { createdAt: raw.slice(0, idx), id: raw.slice(idx + 1) }
}

function isBeforeCursor(createdAt: string | undefined, id: string, boundary: DetailCursor): boolean {
  const ts = createdAt ?? ""
  return ts < boundary.createdAt || (ts === boundary.createdAt && id < boundary.id)
}

function resolveFreshBoundary(page: BotTaskDetailResponse): DetailCursor | null {
  const parsed = parseCursor(page.nextBeforeCursor)
  if (parsed) return parsed
  let oldest: DetailCursor | null = null
  for (const item of [...page.replies, ...page.events]) {
    const createdAt = item.createdAt ?? ""
    if (!oldest || isBeforeCursor(createdAt, item.id, oldest)) {
      oldest = { createdAt, id: item.id }
    }
  }
  return oldest
}

function mergeFreshHeadPage(
  prev: InfiniteData<BotTaskDetailResponse, string | null>,
  freshPage0: BotTaskDetailResponse,
): InfiniteData<BotTaskDetailResponse, string | null> | null {
  if (!freshPage0.hasMoreOlder) {
    return { pages: [freshPage0], pageParams: [null] }
  }

  const existingReplyIds = new Set<string>()
  const existingEventIds = new Set<string>()
  for (const page of prev.pages) {
    for (const r of page.replies) existingReplyIds.add(r.id)
    for (const e of page.events) existingEventIds.add(e.id)
  }

  const freshHasItems = freshPage0.replies.length > 0 || freshPage0.events.length > 0
  const hasOverlap =
    !freshHasItems
    || freshPage0.replies.some((r) => existingReplyIds.has(r.id))
    || freshPage0.events.some((e) => existingEventIds.has(e.id))
  if (!hasOverlap) return null

  const prevHead = prev.pages[0]!
  const boundary = resolveFreshBoundary(freshPage0)
  const freshReplyIds = new Set(freshPage0.replies.map((r) => r.id))
  const freshEventIds = new Set(freshPage0.events.map((e) => e.id))

  const bridgeReplies = boundary
    ? prevHead.replies.filter((r) => !freshReplyIds.has(r.id) && isBeforeCursor(r.createdAt, r.id, boundary))
    : []
  const bridgeEvents = boundary
    ? prevHead.events.filter((e) => !freshEventIds.has(e.id) && isBeforeCursor(e.createdAt, e.id, boundary))
    : []

  const mergedHead: BotTaskDetailResponse = {
    ...freshPage0,
    replies: [...bridgeReplies, ...freshPage0.replies],
    events: [...bridgeEvents, ...freshPage0.events],
    hasMoreOlder: prevHead.hasMoreOlder,
    nextBeforeCursor: prevHead.nextBeforeCursor,
  }
  return {
    ...prev,
    pages: [mergedHead, ...prev.pages.slice(1)],
  }
}

const REFRESH_COALESCE_MS = 250
const slotsByClient = new WeakMap<QueryClient, Map<string, RefreshSlot>>()

function clearSlot(slot: RefreshSlot): void {
  if (slot.timer) {
    clearTimeout(slot.timer)
    slot.timer = undefined
  }
  if (slot.controller) {
    slot.controller.abort()
    slot.controller = undefined
  }
  slot.pending = false
}

export function cancelBotTaskDetailRefresh(queryClient: QueryClient, messageId?: string): void {
  const slots = slotsByClient.get(queryClient)
  if (!slots) return
  if (messageId) {
    const slot = slots.get(messageId)
    if (slot) clearSlot(slot)
    slots.delete(messageId)
    return
  }
  for (const slot of slots.values()) {
    clearSlot(slot)
  }
  slots.clear()
}

export function markBotTaskDetailNotFound(
  queryClient: QueryClient,
  messageId: string,
  error?: unknown,
): void {
  cancelBotTaskDetailRefresh(queryClient, messageId)
  const key = communityKeys.botTaskDetail(messageId)
  const query = queryClient.getQueryCache().find({ queryKey: key, exact: true })
  if (!query || isBotTaskDetailQueryNotFound(query)) return
  const notFoundError = error instanceof Error && isBotTaskDetailNotFoundError(error)
    ? error
    : new ApiError("task not found", 404)
  if (query.state.fetchStatus === "fetching") void query.cancel({ revert: false })
  query.setState({
    ...query.state,
    data: undefined,
    error: notFoundError,
    errorUpdateCount: query.state.errorUpdateCount + 1,
    errorUpdatedAt: Date.now(),
    fetchFailureCount: 0,
    fetchFailureReason: null,
    fetchMeta: null,
    fetchStatus: "idle",
    isInvalidated: false,
    status: "error",
  })
}

function getOrCreateSlots(queryClient: QueryClient): Map<string, RefreshSlot> {
  let slots = slotsByClient.get(queryClient)
  if (!slots) {
    slots = new Map()
    slotsByClient.set(queryClient, slots)
  }
  return slots
}

function armRefreshTimer(
  queryClient: QueryClient,
  messageId: string,
  slot: RefreshSlot,
  delayMs = REFRESH_COALESCE_MS,
): void {
  const key = communityKeys.botTaskDetail(messageId)
  slot.delayMs = delayMs
  slot.timer = setTimeout(() => {
    slot.timer = undefined
    slot.delayMs = undefined
    const slots = slotsByClient.get(queryClient)
    if (slots?.get(messageId) !== slot) return

    const query = queryClient.getQueryCache().find({ queryKey: key, exact: true })
    if (!query || query.getObserversCount() === 0) {
      slots.delete(messageId)
      return
    }
    if (!slot.allowNotFoundRecovery && isBotTaskDetailQueryNotFound(query)) {
      slots.delete(messageId)
      return
    }
    // Never interrupt an in-flight fetchNextPage or active query fetch; retry after debounce.
    if (query.state.fetchStatus === "fetching") {
      armRefreshTimer(queryClient, messageId, slot)
      return
    }

    const current = queryClient.getQueryData<InfiniteData<BotTaskDetailResponse, string | null>>(key)
    if (!current || current.pages.length <= 1) {
      const wasSteerAck = Boolean(slot.steerAck)
      slots.delete(messageId)
      if (wasSteerAck) steerAckRefreshingIds.add(messageId)
      void queryClient.invalidateQueries(
        { queryKey: key, exact: true, refetchType: "active" },
        { cancelRefetch: false },
      ).finally(() => {
        steerAckRefreshingIds.delete(messageId)
        if (wasSteerAck && isAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT, messageId)) {
          notifyAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT)
        }
      })
      return
    }

    const controller = new AbortController()
    slot.controller = controller
    slot.allowNotFoundRecovery = false
    const wasSteerAck = Boolean(slot.steerAck)
    slot.steerAck = false
    void fetchBotTaskDetailPage(messageId, null, controller.signal, "refresh")
      .then((freshPage0) => {
        if (controller.signal.aborted || slotsByClient.get(queryClient)?.get(messageId) !== slot) return
        const latestQuery = queryClient.getQueryCache().find({ queryKey: key, exact: true })
        if (!latestQuery || latestQuery.getObserversCount() === 0) return

        let needsFullInvalidate = false
        queryClient.setQueryData<InfiniteData<BotTaskDetailResponse, string | null>>(key, (prev) => {
          if (!prev || prev.pages.length === 0) return prev
          if (prev.pages.length === 1) return { pages: [freshPage0], pageParams: [null] }
          const merged = mergeFreshHeadPage(prev, freshPage0)
          if (!merged) {
            needsFullInvalidate = true
            return prev
          }
          return merged
        })
        if (needsFullInvalidate) {
          if (wasSteerAck) steerAckRefreshingIds.add(messageId)
          void queryClient.invalidateQueries(
            { queryKey: key, exact: true, refetchType: "active" },
            { cancelRefetch: false },
          ).finally(() => {
            steerAckRefreshingIds.delete(messageId)
            if (wasSteerAck && isAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT, messageId)) {
              notifyAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT)
            }
          })
        } else if (wasSteerAck) {
          markAnalyticsTimerPhase(BOT_STEER_ACK_EVENT, "fetch_ready", messageId)
          if (isAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT, messageId)) {
            notifyAnalyticsTimerFetchReady(BOT_STEER_ACK_EVENT)
          }
        }
      })
      .catch((err) => {
        if (controller.signal.aborted || slotsByClient.get(queryClient)?.get(messageId) !== slot) return
        if (isBotTaskDetailNotFoundError(err)) {
          slot.pending = false
          slotsByClient.get(queryClient)?.delete(messageId)
          markBotTaskDetailNotFound(queryClient, messageId, err)
        }
      })
      .finally(() => {
        const activeSlots = slotsByClient.get(queryClient)
        if (activeSlots?.get(messageId) !== slot) return
        slot.controller = undefined
        const latestQuery = queryClient.getQueryCache().find({ queryKey: key, exact: true })
        if (
          slot.pending
          && latestQuery
          && latestQuery.getObserversCount() > 0
          && (slot.allowNotFoundRecovery || !isBotTaskDetailQueryNotFound(latestQuery))
        ) {
          slot.pending = false
          armRefreshTimer(queryClient, messageId, slot)
        } else {
          activeSlots.delete(messageId)
        }
      })
  }, delayMs)
}

export function scheduleBotTaskDetailNewestRefresh(
  queryClient: QueryClient,
  messageId: string,
  options?: { delayMs?: number; allowNotFoundRecovery?: boolean; steerAck?: boolean },
): void {
  const key = communityKeys.botTaskDetail(messageId)
  const query = queryClient.getQueryCache().find({ queryKey: key, exact: true })
  if (!query) return
  if (query.getObserversCount() === 0) {
    if (options?.allowNotFoundRecovery && isBotTaskDetailQueryNotFound(query)) {
      queryClient.removeQueries({ queryKey: key, exact: true })
    }
    return
  }
  if (!options?.allowNotFoundRecovery && isBotTaskDetailQueryNotFound(query)) {
    if (!slotsByClient.get(queryClient)?.get(messageId)?.allowNotFoundRecovery) {
      cancelBotTaskDetailRefresh(queryClient, messageId)
    }
    return
  }

  const slots = getOrCreateSlots(queryClient)
  let slot = slots.get(messageId)
  if (!slot) {
    slot = { pending: false }
    slots.set(messageId, slot)
  }
  if (options?.allowNotFoundRecovery) slot.allowNotFoundRecovery = true
  if (options?.steerAck) slot.steerAck = true
  if (slot.controller) {
    slot.pending = true
    return
  }
  const requestedDelay = options?.delayMs ?? REFRESH_COALESCE_MS
  if (slot.timer) {
    if (requestedDelay < (slot.delayMs ?? REFRESH_COALESCE_MS)) {
      clearTimeout(slot.timer)
      slot.timer = undefined
      armRefreshTimer(queryClient, messageId, slot, requestedDelay)
    }
    return
  }
  armRefreshTimer(queryClient, messageId, slot, requestedDelay)
}
