import type { BotTaskEventKind } from "@alook/shared"
import type { BotTask, BotTaskEvent, BotTaskStatus } from "@/lib/community/models/bot-task"
import type { Msg } from "@/lib/community/models/message"

export {
  countOpenBotTasks,
  type BotTask,
  type BotTaskEvent,
  type BotTaskParticipant,
  type BotTaskStatus,
  type TaskOverviewGroupBy,
} from "@/lib/community/models/bot-task"

const TASK_STATUS_ORDER: readonly BotTaskStatus[] = ["blocked", "running", "done"]
const STATUS_PRIORITY: Record<BotTaskStatus, number> = { blocked: 0, running: 1, done: 2 }

function parseTimestamp(iso: string | undefined): number {
  if (!iso) return 0
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}

export function groupTasksByStatus(tasks: readonly BotTask[]): Array<{ status: BotTaskStatus; tasks: BotTask[] }> {
  const buckets = new Map<BotTaskStatus, BotTask[]>(TASK_STATUS_ORDER.map((s) => [s, []]))
  for (const task of tasks) buckets.get(task.status)?.push(task)
  return TASK_STATUS_ORDER.map((status) => {
    const list = buckets.get(status) ?? []
    list.sort((a, b) => parseTimestamp(b.updatedAt) - parseTimestamp(a.updatedAt))
    return { status, tasks: list }
  })
}

type TaskBotGroup = {
  botId: string
  botName: string
  botAvatar?: string
  activeTasks: BotTask[]
  doneTasks: BotTask[]
  blockedCount: number
}

export function groupTasksByBot(tasks: readonly BotTask[]): TaskBotGroup[] {
  const map = new Map<string, TaskBotGroup>()
  for (const task of tasks) {
    for (const p of task.participants) {
      let group = map.get(p.botId)
      if (!group) {
        group = { botId: p.botId, botName: p.botName, botAvatar: p.botAvatar, activeTasks: [], doneTasks: [], blockedCount: 0 }
        map.set(p.botId, group)
      }
      const botScoped: BotTask = {
        ...task,
        status: p.status,
        latestNote: p.latestNote ?? task.latestNote,
        updatedAt: p.updatedAt,
        participants: [p],
      }
      if (p.status === "done") group.doneTasks.push(botScoped)
      else {
        group.activeTasks.push(botScoped)
        if (p.status === "blocked") group.blockedCount += 1
      }
    }
  }
  const groups = [...map.values()]
  for (const group of groups) {
    group.activeTasks.sort((a, b) => STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status] || parseTimestamp(b.updatedAt) - parseTimestamp(a.updatedAt))
    group.doneTasks.sort((a, b) => parseTimestamp(b.updatedAt) - parseTimestamp(a.updatedAt))
  }
  return groups.sort((a, b) => b.blockedCount - a.blockedCount || b.activeTasks.length - a.activeTasks.length || a.botName.localeCompare(b.botName))
}

type TaskTimelineItem =
  | { kind: "message"; id: string; createdAt: string; message: Msg; isSource: boolean }
  | { kind: "event"; id: string; createdAt: string; event: BotTaskEvent; actionLabel: string }

function eventActionLabel(kind: BotTaskEventKind): string {
  switch (kind) {
    case "marked": return "started working"
    case "blocked": return "is blocked"
    case "resumed": return "resumed working"
    case "done": return "finished"
    case "progress": return "posted an update"
  }
}

export function buildTaskDetailTimeline(
  sourceMessage: Msg | null,
  replies: readonly Msg[],
  events: readonly BotTaskEvent[],
): TaskTimelineItem[] {
  const items: Array<{ item: TaskTimelineItem; ts: number; rank: number; order: number }> = []
  let order = 0
  if (sourceMessage) {
    items.push({
      item: { kind: "message", id: `msg:${sourceMessage.id}`, createdAt: sourceMessage.createdAt ?? "", message: sourceMessage, isSource: true },
      ts: parseTimestamp(sourceMessage.createdAt),
      rank: 0,
      order: order++,
    })
  }
  for (const message of replies) {
    if (sourceMessage && message.id === sourceMessage.id) continue
    items.push({
      item: { kind: "message", id: `msg:${message.id}`, createdAt: message.createdAt ?? "", message, isSource: false },
      ts: parseTimestamp(message.createdAt),
      rank: 1,
      order: order++,
    })
  }
  for (const event of events) {
    items.push({
      item: { kind: "event", id: `ev:${event.id}`, createdAt: event.createdAt, event, actionLabel: eventActionLabel(event.kind) },
      ts: parseTimestamp(event.createdAt),
      rank: 2,
      order: order++,
    })
  }
  items.sort((a, b) => (a.rank === 0 ? -1 : b.rank === 0 ? 1 : a.ts !== b.ts ? a.ts - b.ts : a.rank !== b.rank ? a.rank - b.rank : a.order - b.order))
  return items.map((entry) => entry.item)
}
