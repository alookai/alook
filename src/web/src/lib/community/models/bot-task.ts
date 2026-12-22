import type { BotTaskEventKind } from "@alook/shared"
import type { Msg } from "@/lib/community/models/message"

export type BotTaskStatus = "blocked" | "running" | "done"

export type BotTaskParticipant = {
  botId: string
  botName: string
  botAvatar?: string
  status: BotTaskStatus
  latestNote?: string | null
  updatedAt: string
  createdAt: string
}

export type BotTaskEvent = {
  id: string
  botId: string
  botName: string
  botAvatar?: string
  kind: BotTaskEventKind
  note?: string | null
  createdAt: string
}

export type BotTask = {
  id: string
  messageId: string
  channelId: string
  channelName?: string | null
  channelType?: string | null
  serverId?: string | null
  serverName?: string | null
  parentChannelId?: string | null
  messageSeq?: number
  title: string
  status: BotTaskStatus
  latestNote?: string | null
  updatedAt: string
  createdAt: string
  participants: readonly BotTaskParticipant[]
}

export type TaskOverviewGroupBy = "status" | "bot"

const OPEN_STATUS_ORDER: readonly ("blocked" | "running")[] = ["blocked", "running"]
const STATUS_RANK: Record<BotTaskStatus, number> = { blocked: 0, running: 1, done: 2 }
const EVENT_LABELS: Record<BotTaskEventKind, string> = {
  marked: "started working",
  blocked: "is blocked",
  resumed: "resumed working",
  done: "finished",
  progress: "posted an update",
}
const ts = (iso: string | undefined) => {
  const n = iso ? Date.parse(iso) : NaN
  return Number.isFinite(n) ? n : 0
}

export function countOpenBotTasks(tasks: readonly BotTask[] | undefined): number {
  if (!tasks?.length) return 0
  let count = 0
  for (const task of tasks) if (task.status !== "done") count += 1
  return count
}

export function groupTasksByStatus(tasks: readonly BotTask[]) {
  const buckets = new Map<"blocked" | "running", BotTask[]>(OPEN_STATUS_ORDER.map((s) => [s, []]))
  for (const t of tasks) if (t.status !== "done") buckets.get(t.status)?.push(t)
  return OPEN_STATUS_ORDER.map((status) => ({
    status,
    tasks: (buckets.get(status) ?? []).sort((a, b) => ts(b.updatedAt) - ts(a.updatedAt)),
  }))
}

export function groupTasksByBot(tasks: readonly BotTask[]) {
  const map = new Map<string, { botId: string; botName: string; botAvatar?: string; activeTasks: BotTask[]; blockedCount: number }>()
  for (const task of tasks) {
    if (task.status === "done") continue
    for (const p of task.participants) {
      if (p.status === "done") continue
      const g = map.get(p.botId) ?? { botId: p.botId, botName: p.botName, botAvatar: p.botAvatar, activeTasks: [], blockedCount: 0 }
      map.set(p.botId, g)
      const scoped: BotTask = { ...task, status: p.status, latestNote: p.latestNote ?? task.latestNote, updatedAt: p.updatedAt, participants: [p] }
      g.activeTasks.push(scoped)
      if (p.status === "blocked") g.blockedCount += 1
    }
  }
  return [...map.values()]
    .map((g) => ({
      ...g,
      activeTasks: g.activeTasks.sort((a, b) => STATUS_RANK[a.status] - STATUS_RANK[b.status] || ts(b.updatedAt) - ts(a.updatedAt)),
    }))
    .sort((a, b) => b.blockedCount - a.blockedCount || b.activeTasks.length - a.activeTasks.length || a.botName.localeCompare(b.botName))
}

export function taskChannelPillMeta(
  task: Pick<BotTask, "channelName" | "channelType" | "participants">,
  serverName?: string | null,
): { showIcon: boolean; icon?: "channel" | "group"; serverPrefix?: string; label: string } {
  if (task.channelName) {
    return {
      showIcon: true,
      icon: task.channelType === "group_dm" ? "group" : "channel",
      serverPrefix: task.channelType === "group_dm" ? "Group" : (serverName || undefined),
      label: task.channelName,
    }
  }
  if (task.channelType === "work" || task.channelType === "work_thread") {
    return { showIcon: false, serverPrefix: "Workbench", label: "Work thread" }
  }
  if (task.channelType === "group_dm") {
    return { showIcon: true, icon: "group", serverPrefix: "Group", label: "Group chat" }
  }
  if (task.channelType === "dm") {
    return { showIcon: false, serverPrefix: "DM", label: `@${task.participants[0]?.botName ?? "Bot"}` }
  }
  return { showIcon: true, serverPrefix: serverName || undefined, label: "channel" }
}

type TaskTimelineItem =
  | { kind: "message"; id: string; createdAt: string; message: Msg; isSource: boolean }
  | { kind: "event"; id: string; createdAt: string; event: BotTaskEvent; actionLabel: string }

export function buildTaskDetailTimeline(sourceMessage: Msg | null, replies: readonly Msg[], events: readonly BotTaskEvent[]): TaskTimelineItem[] {
  const items: Array<{ item: TaskTimelineItem; t: number; rank: number; i: number }> = []
  let i = 0
  if (sourceMessage) items.push({ item: { kind: "message", id: `msg:${sourceMessage.id}`, createdAt: sourceMessage.createdAt ?? "", message: sourceMessage, isSource: true }, t: ts(sourceMessage.createdAt), rank: 0, i: i++ })
  for (const m of replies) if (!sourceMessage || m.id !== sourceMessage.id) items.push({ item: { kind: "message", id: `msg:${m.id}`, createdAt: m.createdAt ?? "", message: m, isSource: false }, t: ts(m.createdAt), rank: 1, i: i++ })
  for (const e of events) items.push({ item: { kind: "event", id: `ev:${e.id}`, createdAt: e.createdAt, event: e, actionLabel: EVENT_LABELS[e.kind] }, t: ts(e.createdAt), rank: 2, i: i++ })
  return items.sort((a, b) => (a.rank === 0 ? -1 : b.rank === 0 ? 1 : a.t !== b.t ? a.t - b.t : a.rank !== b.rank ? a.rank - b.rank : a.i - b.i)).map((x) => x.item)
}
