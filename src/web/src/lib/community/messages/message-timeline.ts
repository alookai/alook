import type { Msg } from "@/lib/community/models/message"

export type TimelineParticipant = {
  id?: string
  name: string
  avatar?: string | null
}

export type TimelineAnchor = {
  id: string
  seq?: number
  inWindow: boolean
  orderIndex: number
  author: string
  createdAt?: string
  replyCount: number
  summaryLabel?: string
  participants: TimelineParticipant[]
  secondaryAuthor?: string
  rootMessage?: Msg
  externalAuthorId?: string
  externalText?: string
  secondaryMessage?: Msg
  threadName?: string
}

export type MessageTimelineModel = {
  anchors: TimelineAnchor[]
  rootByMessageId: Map<string, string>
}

type AnchorBucket = {
  rootId: string
  orderIndex: number
  rootMessage?: Msg
  external?: { authorId?: string; authorName: string; text: string; firstReplyIndex: number }
  replyCount: number
  latestReply?: Msg
  threadCount: number
  threadName?: string
  participants: TimelineParticipant[]
}

export const MAX_TIMELINE_SCAN_MESSAGES = 400
const MAX_PARTICIPANTS = 4

const isEligible = (m: Msg) => !m.failed && m.type !== "system" && !m.botMemoryUpdate && !m.botError
const pluralReplies = (n: number) => (n === 1 ? "1 reply" : `${n} replies`)
const authorOf = (name: string | undefined, id: string | undefined, resolve?: (userId: string) => string) =>
  name || (id ? resolve?.(id) : undefined) || "Unknown"

function pushParticipant(list: TimelineParticipant[], candidate: TimelineParticipant): void {
  if (list.length >= MAX_PARTICIPANTS) return
  const key = candidate.id ?? candidate.name
  if (!key || list.some((p) => (p.id ?? p.name) === key)) return
  list.push(candidate)
}

export function buildMessageTimeline(
  messages: readonly Msg[],
  options: { viewerUserId?: string; resolveUserName?: (userId: string) => string } = {},
): MessageTimelineModel {
  const { viewerUserId, resolveUserName } = options
  const rootByMessageId = new Map<string, string>()
  if (messages.length === 0) return { anchors: [], rootByMessageId }

  const offset = Math.max(0, messages.length - MAX_TIMELINE_SCAN_MESSAGES)
  const windowMessages = offset > 0 ? messages.slice(offset) : messages

  const byId = new Map<string, Msg>()
  const indexById = new Map<string, number>()
  for (let i = 0; i < windowMessages.length; i += 1) {
    const m = windowMessages[i]!
    if (!m.failed) { byId.set(m.id, m); indexById.set(m.id, offset + i) }
  }

  // Iterative path-compressed root resolution: strict O(N) even on 400-deep chains.
  const resolvedRoot = new Map<string, string>()
  const externalRoots = new Map<string, NonNullable<AnchorBucket["external"]>>()
  const path: string[] = []
  const visiting = new Set<string>()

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
          if (!externalRoots.has(parentId)) {
            externalRoots.set(parentId, {
              authorId: msg.replyTo.authorId,
              authorName: msg.replyTo.authorName,
              text: msg.replyTo.text,
              firstReplyIndex: indexById.get(curr) ?? 0,
            })
          }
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

  const buckets = new Map<string, AnchorBucket>()
  const ensureBucket = (rootId: string): AnchorBucket | null => {
    const existing = buckets.get(rootId)
    if (existing) return existing
    const rootMessage = byId.get(rootId)
    const external = rootMessage ? undefined : externalRoots.get(rootId)
    if (!rootMessage && !external) return null
    const bucket: AnchorBucket = {
      rootId,
      orderIndex: rootMessage ? (indexById.get(rootId) ?? 0) : external!.firstReplyIndex - 0.5,
      rootMessage,
      external,
      replyCount: 0,
      threadCount: 0,
      participants: [],
    }
    buckets.set(rootId, bucket)
    if (rootMessage) rootByMessageId.set(rootId, rootId)
    return bucket
  }

  for (let i = 0; i < windowMessages.length; i += 1) {
    const msg = windowMessages[i]!
    if (!isEligible(msg)) continue
    const rootId = resolveRoot(msg.id)
    if (rootId !== msg.id) {
      const bucket = ensureBucket(rootId)
      if (bucket) {
        bucket.replyCount += 1
        bucket.latestReply = msg
        pushParticipant(bucket.participants, {
          id: msg.authorId,
          name: authorOf(msg.authorName, msg.authorId, resolveUserName),
          avatar: msg.authorAvatar,
        })
        rootByMessageId.set(msg.id, rootId)
      }
    } else if (viewerUserId && msg.authorId === viewerUserId) {
      ensureBucket(msg.id)
    }

    if (msg.thread) {
      const bucket = ensureBucket(rootId)
      if (bucket) {
        bucket.threadCount += msg.thread.messageCount
        bucket.threadName ||= msg.thread.name ?? undefined
        for (const part of msg.thread.participants ?? []) {
          pushParticipant(bucket.participants, { id: part.id, name: part.name, avatar: part.avatar })
        }
        rootByMessageId.set(msg.id, rootId)
      }
    }
  }

  if (buckets.size === 0) return { anchors: [], rootByMessageId }

  const anchors = [...buckets.values()]
    .sort((a, b) => a.orderIndex - b.orderIndex)
    .map<TimelineAnchor>((b) => {
      const total = b.replyCount + b.threadCount
      return {
        id: b.rootId,
        seq: b.rootMessage?.seq,
        inWindow: Boolean(b.rootMessage),
        orderIndex: b.orderIndex,
        author: b.rootMessage
          ? authorOf(b.rootMessage.authorName, b.rootMessage.authorId, resolveUserName)
          : authorOf(b.external?.authorName, b.external?.authorId, resolveUserName),
        createdAt: b.rootMessage?.createdAt,
        replyCount: total,
        summaryLabel: total > 0 ? pluralReplies(total) : undefined,
        participants: b.participants,
        secondaryAuthor: b.latestReply ? authorOf(b.latestReply.authorName, b.latestReply.authorId, resolveUserName) : undefined,
        rootMessage: b.rootMessage,
        externalAuthorId: b.external?.authorId,
        externalText: b.external?.text,
        secondaryMessage: b.latestReply,
        threadName: b.threadName,
      }
    })
  return { anchors, rootByMessageId }
}

export function computeTimelineMaxTicks(railHeight: number): number {
  if (!Number.isFinite(railHeight) || railHeight <= 0) return 3
  return Math.max(3, Math.min(20, Math.floor((railHeight * 0.7) / 11)))
}

export function sampleTimelineAnchors(
  anchors: readonly TimelineAnchor[],
  railHeight: number,
  activeId: string | null,
  pinnedId: string | null,
): TimelineAnchor[] {
  const maxTicks = computeTimelineMaxTicks(railHeight)
  const count = anchors.length
  if (count <= maxTicks) return anchors as TimelineAnchor[]

  const selected = new Set<number>()
  for (let i = 0; i < maxTicks; i += 1) selected.add(Math.round((i * (count - 1)) / (maxTicks - 1)))

  const pinned = new Set<number>([0, count - 1])
  for (const id of [activeId, pinnedId]) {
    if (!id) continue
    const idx = anchors.findIndex((anchor) => anchor.id === id)
    if (idx < 0) continue
    pinned.add(idx)
    if (selected.has(idx)) continue
    let replace = -1
    let bestDist = Infinity
    for (const candidate of selected) {
      if (pinned.has(candidate)) continue
      const dist = Math.abs(candidate - idx)
      if (dist < bestDist) { bestDist = dist; replace = candidate }
    }
    if (replace >= 0) selected.delete(replace)
    selected.add(idx)
  }

  return [...selected].sort((a, b) => a - b).map((idx) => anchors[idx]!)
}
