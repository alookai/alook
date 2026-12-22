import { buildMessageTimeline } from "@/lib/community/messages/message-timeline"
import type { Msg } from "@/lib/community/models/message"

export type BotTaskStatus = "needs_you" | "working" | "waiting" | "done"

export type BotTaskEntry = {
  id: string
  status?: BotTaskStatus
  text?: string
  createdAt: string
}

export type BotTask = {
  id: string
  botId: string
  botName: string
  botAvatar?: string
  channelId: string
  channelName?: string
  messageId: string
  messageSeq?: number
  title: string
  status: BotTaskStatus
  latestNote?: string
  entryCount: number
  updatedAt: string
  createdAt: string
  entries?: BotTaskEntry[]
}

export type TaskOverviewGroupBy = "status" | "bot"

export function countOpenBotTasks(tasks: readonly BotTask[] | undefined): number {
  if (!tasks?.length) return 0
  let count = 0
  for (const task of tasks) {
    if (task.status !== "done") count += 1
  }
  return count
}

export const TASK_STATUS_ORDER: readonly BotTaskStatus[] = [
  "needs_you",
  "working",
  "waiting",
  "done",
]

const STATUS_PRIORITY: Record<BotTaskStatus, number> = {
  needs_you: 0,
  working: 1,
  waiting: 2,
  done: 3,
}

export type TaskStatusGroup = {
  status: BotTaskStatus
  tasks: BotTask[]
}

export type TaskBotGroup = {
  botId: string
  botName: string
  botAvatar?: string
  activeTasks: BotTask[]
  doneTasks: BotTask[]
  needsYouCount: number
}

function parseTimestamp(iso: string | undefined): number {
  if (!iso) return 0
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}

export function groupTasksByStatus(tasks: readonly BotTask[]): TaskStatusGroup[] {
  const buckets = new Map<BotTaskStatus, BotTask[]>()
  for (const status of TASK_STATUS_ORDER) buckets.set(status, [])

  for (const task of tasks) {
    buckets.get(task.status)?.push(task)
  }

  return TASK_STATUS_ORDER.map((status) => {
    const groupTasks = buckets.get(status) ?? []
    groupTasks.sort((a, b) => parseTimestamp(b.updatedAt) - parseTimestamp(a.updatedAt))
    return { status, tasks: groupTasks }
  })
}

export function groupTasksByBot(tasks: readonly BotTask[]): TaskBotGroup[] {
  const map = new Map<string, TaskBotGroup>()
  for (const task of tasks) {
    let group = map.get(task.botId)
    if (!group) {
      group = {
        botId: task.botId,
        botName: task.botName,
        botAvatar: task.botAvatar,
        activeTasks: [],
        doneTasks: [],
        needsYouCount: 0,
      }
      map.set(task.botId, group)
    }
    if (task.status === "done") {
      group.doneTasks.push(task)
    } else {
      group.activeTasks.push(task)
      if (task.status === "needs_you") group.needsYouCount += 1
    }
  }

  const groups = [...map.values()]
  for (const group of groups) {
    group.activeTasks.sort((a, b) => {
      const rankDiff = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status]
      return rankDiff !== 0 ? rankDiff : parseTimestamp(b.updatedAt) - parseTimestamp(a.updatedAt)
    })
    group.doneTasks.sort((a, b) => parseTimestamp(b.updatedAt) - parseTimestamp(a.updatedAt))
  }

  groups.sort((a, b) => {
    if (b.needsYouCount !== a.needsYouCount) return b.needsYouCount - a.needsYouCount
    if (b.activeTasks.length !== a.activeTasks.length) return b.activeTasks.length - a.activeTasks.length
    return a.botName.localeCompare(b.botName)
  })

  return groups
}

export function formatTaskUpdateCount(count: number): string | undefined {
  if (count <= 0) return undefined
  return count === 1 ? "1 update" : `${count} updates`
}

export function extractTaskReplyChain(
  messages: readonly Msg[],
  sourceMessageId: string,
): Msg[] {
  if (!messages.length || !sourceMessageId) return []

  const timeline = buildMessageTimeline(messages)
  const targetRootId = timeline.rootByMessageId.get(sourceMessageId) ?? sourceMessageId
  const matched: Msg[] = []
  const seen = new Set<string>()

  for (const message of messages) {
    if (message.failed || message.deletedAt || message.type === "system") continue
    const belongs =
      message.id === sourceMessageId
      || message.replyTo?.id === sourceMessageId
      || (timeline.rootByMessageId.get(message.id) === targetRootId
        && (targetRootId === sourceMessageId || message.id === targetRootId))
    if (!belongs || seen.has(message.id)) continue
    seen.add(message.id)
    matched.push(message)
  }

  matched.sort((a, b) => {
    if (a.id === sourceMessageId && b.id !== sourceMessageId) return -1
    if (b.id === sourceMessageId && a.id !== sourceMessageId) return 1
    return parseTimestamp(a.createdAt) - parseTimestamp(b.createdAt)
  })

  return matched
}

export type TaskTimelineItem =
  | {
      kind: "message"
      id: string
      createdAt: string
      message: Msg
      isSource: boolean
    }
  | {
      kind: "entry"
      id: string
      createdAt: string
      entry: BotTaskEntry
      actionLabel: string
    }

function entryActionLabel(entry: BotTaskEntry, seenWorking: boolean): string {
  if (entry.status === "needs_you") return "needs your input"
  if (entry.status === "working") return seenWorking ? "resumed working" : "started working"
  if (entry.status === "waiting") return "is waiting"
  if (entry.status === "done") return "marked done"
  return "posted an update"
}

export function buildTaskDetailTimeline(
  task: BotTask,
  replyChainMessages: readonly Msg[],
): TaskTimelineItem[] {
  const items: Array<{ item: TaskTimelineItem; ts: number; rank: number; order: number }> = []
  let order = 0

  for (const message of replyChainMessages) {
    const isSource = message.id === task.messageId
    items.push({
      item: {
        kind: "message",
        id: `msg:${message.id}`,
        createdAt: message.createdAt ?? task.createdAt,
        message,
        isSource,
      },
      ts: parseTimestamp(message.createdAt ?? task.createdAt),
      rank: isSource ? 0 : 1,
      order: order++,
    })
  }

  const orderedEntries = [...(task.entries ?? [])].sort(
    (a, b) => parseTimestamp(a.createdAt) - parseTimestamp(b.createdAt),
  )

  let seenWorking = false
  for (const entry of orderedEntries) {
    const actionLabel = entryActionLabel(entry, seenWorking)
    if (entry.status === "working") seenWorking = true
    items.push({
      item: {
        kind: "entry",
        id: `entry:${entry.id}`,
        createdAt: entry.createdAt,
        entry,
        actionLabel,
      },
      ts: parseTimestamp(entry.createdAt),
      rank: 2,
      order: order++,
    })
  }

  items.sort((a, b) => {
    if (a.rank === 0 && b.rank !== 0) return -1
    if (b.rank === 0 && a.rank !== 0) return 1
    if (a.ts !== b.ts) return a.ts - b.ts
    if (a.rank !== b.rank) return a.rank - b.rank
    return a.order - b.order
  })

  return items.map((entry) => entry.item)
}
