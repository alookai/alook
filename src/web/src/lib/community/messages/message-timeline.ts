import { messagePreviewText } from "@alook/shared"
import type { Msg } from "@/lib/community/models/message"
import type { BotTask, BotTaskStatus } from "@/lib/community/models/bot-task"

const BOT_TASK_PRIORITY: Record<BotTaskStatus, number> = { blocked: 3, running: 2, hold: 1, done: 0 }
const shouldReplaceTimelineTask = (prev: BotTask | undefined, next: BotTask): boolean => {
  if (!prev) return true
  const delta = BOT_TASK_PRIORITY[next.status] - BOT_TASK_PRIORITY[prev.status]
  return delta !== 0 ? delta > 0 : next.updatedAt > prev.updatedAt
}

export type TimelineParticipant = { id?: string; name: string; avatar?: string | null }
export type TimelineAnchor = {
  id: string
  orderIndex: number
  author: string
  replyCount: number
  inlineReplyCount: number
  participants: TimelineParticipant[]
  recentReplies: Msg[]
  rootMessage?: Msg
  externalAuthorId?: string
  externalText?: string
  secondaryMessage?: Msg
  secondaryAuthor?: string
  threadName?: string
  botTask?: BotTask
}
export type MessageTimelineModel = {
  anchors: TimelineAnchor[]
  rootByMessageId: Map<string, string>
  indexById: Map<string, number>
}

export type TimelinePreviewReplyItem = {
  message: Msg
  task?: BotTask
}

export type TimelinePreviewLayout = {
  visibleReplies: TimelinePreviewReplyItem[]
  hiddenInlineCount: number
  rootTask?: BotTask
  fallbackTask?: BotTask
  estimatedHeightPx: number
}

export const MAX_TIMELINE_SCAN_MESSAGES = 400
export const MAX_TIMELINE_RECENT_REPLIES = 6
export const MAX_TIMELINE_PREVIEW_HEIGHT_PX = 420
export const MIN_TIMELINE_PREVIEW_HEIGHT_PX = 240
export const formatTimelineReplyCount = (n: number) => (n === 1 ? "1 reply" : n > 1 ? `${n} replies` : undefined)
export const formatTimelineEarlierCount = (n: number) =>
  n === 1 ? "1 earlier reply" : n > 1 ? `${n} earlier replies` : undefined

const isEligible = (m: Msg) =>
  !m.failed && !m.deletedAt && m.type !== "system" && !m.botMemoryUpdate && !m.botError
const authorOf = (name?: string, id?: string, resolve?: (userId: string) => string) =>
  name || (id ? resolve?.(id) : undefined) || "Unknown"

function pushParticipant(list: TimelineParticipant[], candidate: TimelineParticipant) {
  const key = candidate.id ?? candidate.name
  if (list.length < 4 && key && !list.some((p) => (p.id ?? p.name) === key)) list.push(candidate)
}

export function normalizeTimelinePreviewText(raw: string): string {
  const cleaned = raw
    .replace(/\r\n?/g, "\n")
    .replace(/^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm, "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/(^|[\s([{"'“‘])@([^\s@#]+)#\d{4}(?=\b|[\s,.:;!?)\]}"'”’]|$)/gu, "$1@$2")
    .replace(/https?:\/\/|\/c\/invite\//gi, "")
    .replace(/(?:\*\*|__|~~|`)/g, "")
  const lines = cleaned
    .split("\n")
    .map((line) => line.replace(/^[ \t]*(?:#{1,6}\s+|>\s+)/, "").replace(/[ \t]+/g, " ").trim())
    .filter((line) => line.length > 0)
  return lines.join("\n")
}

export function formatTimelineMessagePreview(
  msg: Msg | undefined,
  externalText?: string,
): { text: string; deleted?: boolean } {
  if (msg?.deletedAt) return { text: "Original message deleted", deleted: true }
  const hasRichOnly = Boolean(
    msg
    && !(msg.content ?? "").trim()
    && (msg.attachments?.length || msg.embeds?.length || msg.pages?.length
      || msg.forwarded || msg.decisionCard || msg.approval
      || msg.botCreation || msg.serverSetup || msg.botTrigger || msg.emailSendApproval || msg.botError),
  )
  if (!hasRichOnly) {
    const raw = msg ? (msg.content ?? "") : (externalText ?? "")
    const normalized = normalizeTimelinePreviewText(raw)
    if (normalized) return { text: normalized }
  }
  const fallback = msg ? messagePreviewText(msg).trim() : externalText?.trim()
  return { text: normalizeTimelinePreviewText(fallback || "Referenced message") || "Referenced message" }
}

function weightedCharUnits(text: string): number {
  let units = 0
  for (const ch of text) units += ch.charCodeAt(0) > 0x2e7f ? 2 : 1
  return units
}

function estimateWrappedLines(text: string, unitsPerLine: number, maxLines: number): number {
  const paragraphs = text.split("\n")
  let total = 0
  for (const paragraph of paragraphs) {
    const units = Math.max(1, weightedCharUnits(paragraph))
    total += Math.max(1, Math.ceil(units / unitsPerLine))
    if (total >= maxLines) return maxLines
  }
  return Math.max(1, total)
}

const CARD_CHROME_PX = 22
const OPENING_HEADER_PX = 34
const OPENING_LINE_PX = 19.25
const REPLY_CHROME_PX = 26
const REPLY_LINE_PX = 17.5
const TASK_PILL_PX = 32
const EARLIER_ROW_PX = 28
const THREAD_FOOTER_PX = 48

export function computeTimelinePreviewMaxHeight(usableHeight: number): number {
  if (!Number.isFinite(usableHeight) || usableHeight <= 0) return MAX_TIMELINE_PREVIEW_HEIGHT_PX
  return Math.max(MIN_TIMELINE_PREVIEW_HEIGHT_PX, Math.min(MAX_TIMELINE_PREVIEW_HEIGHT_PX, usableHeight - 24))
}

export function selectTimelineTailReplies(
  anchor: TimelineAnchor,
  maxHeightPx = MAX_TIMELINE_PREVIEW_HEIGHT_PX,
  botTasksByMessageId?: ReadonlyMap<string, BotTask>,
): TimelinePreviewLayout {
  const budgetPx = Math.max(MIN_TIMELINE_PREVIEW_HEIGHT_PX, Math.min(MAX_TIMELINE_PREVIEW_HEIGHT_PX, maxHeightPx))
  const openingText = formatTimelineMessagePreview(anchor.rootMessage, anchor.externalText).text
  const openingLines = estimateWrappedLines(openingText, 37, 3)
  const rootTask = anchor.rootMessage ? botTasksByMessageId?.get(anchor.rootMessage.id) : undefined
  const openingPx = OPENING_HEADER_PX + openingLines * OPENING_LINE_PX + (rootTask ? TASK_PILL_PX : 0)

  const replies = anchor.recentReplies.slice(-MAX_TIMELINE_RECENT_REPLIES)
  if (replies.length === 0) {
    const fallbackTask = !rootTask ? anchor.botTask : undefined
    const hasThreadFooter = Boolean(anchor.replyCount > 0 || anchor.participants.length > 0 || anchor.threadName)
    const estimatedHeightPx = Math.round(
      CARD_CHROME_PX + openingPx + (fallbackTask ? TASK_PILL_PX : 0) + (hasThreadFooter ? THREAD_FOOTER_PX : 0),
    )
    return { visibleReplies: [], hiddenInlineCount: 0, rootTask, fallbackTask, estimatedHeightPx }
  }

  const replyTaskAt = replies.map((r) => botTasksByMessageId?.get(r.id))
  const replyHeights = replies.map((r, i) => {
    const text = formatTimelineMessagePreview(r).text
    return REPLY_CHROME_PX + estimateWrappedLines(text, 38, 2) * REPLY_LINE_PX + (replyTaskAt[i] ? TASK_PILL_PX : 0)
  })

  const anchorTaskId = anchor.botTask?.messageId
  const taskOnRoot = Boolean(anchorTaskId && rootTask && anchorTaskId === rootTask.messageId)

  const resolveFallback = (chosen: readonly Msg[]) =>
    anchor.botTask && !taskOnRoot && !chosen.some((r) => r.id === anchorTaskId) ? anchor.botTask : undefined

  const totalRepliesPx = replyHeights.reduce((sum, h) => sum + h, 0)
  const allFallback = resolveFallback(replies)
  const totalAllPx = CARD_CHROME_PX + openingPx + (allFallback ? TASK_PILL_PX : 0) + totalRepliesPx + 2
  if (anchor.inlineReplyCount <= replies.length && totalAllPx <= budgetPx) {
    return {
      visibleReplies: replies.map((message, i) => ({ message, task: replyTaskAt[i] })),
      hiddenInlineCount: 0,
      rootTask,
      fallbackTask: allFallback,
      estimatedHeightPx: Math.round(totalAllPx),
    }
  }

  let usedPx = 0
  let count = 0
  for (let i = replies.length - 1; i >= 0; i -= 1) {
    const nextUsed = usedPx + replyHeights[i]!
    const candidate = replies.slice(i)
    const candidateFallback = resolveFallback(candidate)
    const totalCandidatePx =
      CARD_CHROME_PX + openingPx + EARLIER_ROW_PX + (candidateFallback ? TASK_PILL_PX : 0) + nextUsed + 2
    if (count > 0 && totalCandidatePx > budgetPx) break
    usedPx = nextUsed
    count += 1
  }

  const startIdx = replies.length - Math.max(1, count)
  const visibleMsgs = replies.slice(startIdx)
  const visibleReplies = visibleMsgs.map((message, idx) => ({ message, task: replyTaskAt[startIdx + idx] }))
  const hiddenInlineCount = Math.max(0, anchor.inlineReplyCount - visibleReplies.length)
  const fallbackTask = resolveFallback(visibleMsgs)
  const estimatedHeightPx = Math.round(
    CARD_CHROME_PX
    + openingPx
    + (hiddenInlineCount > 0 ? EARLIER_ROW_PX : 0)
    + (fallbackTask ? TASK_PILL_PX : 0)
    + usedPx
    + 2,
  )
  return { visibleReplies, hiddenInlineCount, rootTask, fallbackTask, estimatedHeightPx }
}

export function buildMessageTimeline(
  messages: readonly Msg[],
  { viewerUserId, resolveUserName, botTasksByMessageId }: {
    viewerUserId?: string
    resolveUserName?: (userId: string) => string
    botTasksByMessageId?: ReadonlyMap<string, BotTask>
  } = {},
): MessageTimelineModel {
  const rootByMessageId = new Map<string, string>()
  const indexById = new Map<string, number>()
  if (messages.length === 0) return { anchors: [], rootByMessageId, indexById }

  const offset = Math.max(0, messages.length - MAX_TIMELINE_SCAN_MESSAGES)
  const slice = offset > 0 ? messages.slice(offset) : messages
  const byId = new Map<string, Msg>()
  for (let i = 0; i < slice.length; i += 1) {
    const m = slice[i]!
    if (!m.failed) { byId.set(m.id, m); indexById.set(m.id, offset + i) }
  }

  const resolvedRoot = new Map<string, string>()
  const buckets = new Map<string, TimelineAnchor>()
  const path: string[] = []
  const visiting = new Set<string>()

  const ensureBucket = (rootId: string, ext?: NonNullable<Msg["replyTo"]>, extIdx?: number): TimelineAnchor | null => {
    const existing = buckets.get(rootId)
    if (existing) return existing
    const rootMessage = byId.get(rootId)
    if (!rootMessage && !ext) return null
    const anchor: TimelineAnchor = {
      id: rootId,
      orderIndex: rootMessage ? (indexById.get(rootId) ?? 0) : (extIdx ?? 0) - 0.5,
      author: authorOf(
        rootMessage ? rootMessage.authorName : ext?.authorName,
        rootMessage ? rootMessage.authorId : ext?.authorId,
        resolveUserName,
      ),
      replyCount: 0,
      inlineReplyCount: 0,
      participants: [],
      recentReplies: [],
      rootMessage,
      externalAuthorId: rootMessage ? undefined : ext?.authorId,
      externalText: rootMessage ? undefined : ext?.text,
    }
    buckets.set(rootId, anchor)
    if (rootMessage) rootByMessageId.set(rootId, rootId)
    return anchor
  }

  // Iterative path-compressed root resolution: strict O(N) on deep quote chains.
  const resolveRoot = (startId: string): string => {
    const hit = resolvedRoot.get(startId)
    if (hit !== undefined) return hit
    path.length = 0
    visiting.clear()
    let curr = startId
    let root = startId
    while (true) {
      const cached = resolvedRoot.get(curr)
      if (cached !== undefined) { root = cached; break }
      if (visiting.has(curr)) { root = curr; break }
      visiting.add(curr)
      path.push(curr)
      const msg = byId.get(curr)
      const parentId = msg?.replyTo?.id
      if (!parentId || parentId === curr) { root = curr; break }
      if (!byId.has(parentId)) {
        if (msg.replyTo && !msg.replyTo.deleted) {
          root = parentId
          ensureBucket(parentId, msg.replyTo, indexById.get(curr))
        } else {
          root = curr
        }
        break
      }
      curr = parentId
    }
    for (let i = 0; i < path.length; i += 1) resolvedRoot.set(path[i]!, root)
    return root
  }

  for (let i = 0; i < slice.length; i += 1) {
    const msg = slice[i]!
    if (!isEligible(msg)) continue
    const rootId = resolveRoot(msg.id)
    if (rootId !== msg.id) {
      const bucket = ensureBucket(rootId)
      if (bucket) {
        const name = authorOf(msg.authorName, msg.authorId, resolveUserName)
        bucket.replyCount += 1
        bucket.inlineReplyCount += 1
        bucket.secondaryMessage = msg
        bucket.secondaryAuthor = name
        bucket.recentReplies.push(msg)
        if (bucket.recentReplies.length > MAX_TIMELINE_RECENT_REPLIES) bucket.recentReplies.shift()
        pushParticipant(bucket.participants, { id: msg.authorId, name, avatar: msg.authorAvatar })
        rootByMessageId.set(msg.id, rootId)
      }
    } else if (viewerUserId && msg.authorId === viewerUserId) {
      ensureBucket(msg.id)
    }
    if (msg.thread) {
      const bucket = ensureBucket(rootId)
      if (bucket) {
        bucket.replyCount += msg.thread.messageCount
        bucket.threadName ||= msg.thread.name ?? undefined
        for (const p of msg.thread.participants ?? []) {
          pushParticipant(bucket.participants, { id: p.id, name: p.name, avatar: p.avatar })
        }
        rootByMessageId.set(msg.id, rootId)
      }
    }
    const botTask = botTasksByMessageId?.get(msg.id)
    if (botTask) {
      const bucket = ensureBucket(rootId)
      if (bucket && shouldReplaceTimelineTask(bucket.botTask, botTask)) bucket.botTask = botTask
      rootByMessageId.set(msg.id, rootId)
    }
  }

  return {
    anchors: buckets.size > 0 ? [...buckets.values()].sort((a, b) => a.orderIndex - b.orderIndex) : [],
    rootByMessageId,
    indexById,
  }
}

export const computeTimelineMaxTicks = (railHeight: number) =>
  !Number.isFinite(railHeight) || railHeight <= 0 ? 3 : Math.max(3, Math.min(20, Math.floor((railHeight * 0.7) / 11)))

export function sampleTimelineAnchors(
  anchors: readonly TimelineAnchor[],
  railHeight: number,
): TimelineAnchor[] {
  const maxTicks = computeTimelineMaxTicks(railHeight)
  const count = anchors.length
  if (count <= maxTicks) return anchors as TimelineAnchor[]

  const selected = new Set<number>([0, count - 1])
  const taskIndices: number[] = []
  for (let i = 1; i < count - 1; i += 1) {
    if (anchors[i]!.botTask) taskIndices.push(i)
  }
  taskIndices.sort((a, b) => {
    const taskA = anchors[a]!.botTask!
    const taskB = anchors[b]!.botTask!
    const priorityDelta = BOT_TASK_PRIORITY[taskB.status] - BOT_TASK_PRIORITY[taskA.status]
    if (priorityDelta !== 0) return priorityDelta
    return anchors[b]!.orderIndex - anchors[a]!.orderIndex
  })
  for (let i = 0; i < taskIndices.length && selected.size < maxTicks; i += 1) {
    selected.add(taskIndices[i]!)
  }

  while (selected.size < maxTicks) {
    const chosen = [...selected].sort((a, b) => a - b)
    let bestStart = -1
    let bestEnd = -1
    let bestGap = 1
    for (let i = 0; i < chosen.length - 1; i += 1) {
      const gap = chosen[i + 1]! - chosen[i]!
      if (gap > bestGap) {
        bestGap = gap
        bestStart = chosen[i]!
        bestEnd = chosen[i + 1]!
      }
    }
    if (bestStart < 0) break
    selected.add(Math.floor((bestStart + bestEnd) / 2))
  }

  return [...selected].sort((a, b) => a - b).map((idx) => anchors[idx]!)
}

export function resolveSampledActiveAnchorId(
  allAnchors: readonly TimelineAnchor[],
  sampledAnchors: readonly TimelineAnchor[],
  rawActiveId: string | null,
): string | null {
  if (sampledAnchors.length === 0) return null
  if (!rawActiveId) return sampledAnchors.at(-1)!.id
  for (let i = 0; i < sampledAnchors.length; i += 1) {
    if (sampledAnchors[i]!.id === rawActiveId) return rawActiveId
  }
  const rawAnchor = allAnchors.find((a) => a.id === rawActiveId)
  if (!rawAnchor) return sampledAnchors.at(-1)!.id
  let lo = 0
  let hi = sampledAnchors.length - 1
  let best = 0
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (sampledAnchors[mid]!.orderIndex <= rawAnchor.orderIndex) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return sampledAnchors[best]!.id
}
