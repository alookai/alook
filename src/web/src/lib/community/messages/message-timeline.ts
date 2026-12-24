import { isWorkAgentApprovalCardMessage, type Msg } from "@/lib/community/models/message"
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
  participants: TimelineParticipant[]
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

export const MAX_TIMELINE_SCAN_MESSAGES = 400
export const formatTimelineReplyCount = (n: number) => (n === 1 ? "1 reply" : n > 1 ? `${n} replies` : undefined)

const isEligible = (m: Msg) =>
  !m.failed && !m.deletedAt && m.type !== "system" && !m.botMemoryUpdate && !m.botError && !m.workTurn && !isWorkAgentApprovalCardMessage(m)
const authorOf = (name?: string, id?: string, resolve?: (userId: string) => string) => name || (id ? resolve?.(id) : undefined) || "Unknown"

function pushParticipant(list: TimelineParticipant[], candidate: TimelineParticipant) {
  const key = candidate.id ?? candidate.name
  if (list.length < 4 && key && !list.some((p) => (p.id ?? p.name) === key)) list.push(candidate)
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
      author: authorOf(rootMessage ? rootMessage.authorName : ext?.authorName, rootMessage ? rootMessage.authorId : ext?.authorId, resolveUserName),
      replyCount: 0,
      participants: [],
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
        if (msg.replyTo && !msg.replyTo.deleted) { root = parentId; ensureBucket(parentId, msg.replyTo, indexById.get(curr)) }
        else root = curr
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
        bucket.secondaryMessage = msg
        bucket.secondaryAuthor = name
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
        for (const p of msg.thread.participants ?? []) pushParticipant(bucket.participants, { id: p.id, name: p.name, avatar: p.avatar })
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

  return { anchors: buckets.size > 0 ? [...buckets.values()].sort((a, b) => a.orderIndex - b.orderIndex) : [], rootByMessageId, indexById }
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
