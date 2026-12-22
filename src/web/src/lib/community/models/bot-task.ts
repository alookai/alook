import type { BotTaskEventKind } from "@alook/shared"
import type { Msg } from "@/lib/community/models/message"

export type BotTaskStatus = "blocked" | "running" | "done"

export type BotTaskBlocker = {
  id: string
  name: string
  avatar?: string
}

export type BotTaskParticipant = {
  botId: string
  botName: string
  botAvatar?: string
  status: BotTaskStatus
  latestNote?: string | null
  blockedBy?: readonly BotTaskBlocker[]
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
  blockedBy?: readonly BotTaskBlocker[]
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
  blockedBy?: readonly BotTaskBlocker[]
  updatedAt: string
  createdAt: string
  participants: readonly BotTaskParticipant[]
}

export type TaskOverviewGroupBy = "status" | "bot"
export type TaskDetailMsg = Msg & { channelId?: string }

export type BotTasksResponse = {
  tasks: BotTask[]
}

export type BotTaskDetailResponse = {
  task: BotTask
  sourceMessage: TaskDetailMsg
  replies: TaskDetailMsg[]
  events: BotTaskEvent[]
  canReply: boolean
  replyChannelId?: string | null
  threadChannelId?: string | null
  threadArchived?: boolean
  hasMoreOlder?: boolean
  nextBeforeCursor?: string | null
}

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
      const scoped: BotTask = {
        ...task,
        status: p.status,
        latestNote: p.latestNote ?? task.latestNote,
        blockedBy:
          p.status === "blocked"
            ? (p.blockedBy ?? (task.participants.length === 1 ? task.blockedBy : undefined))
            : undefined,
        updatedAt: p.updatedAt,
        participants: [p],
      }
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

const MENTION_DISCRIMINATOR_RE = /(^|[\s([{"'“‘])@([^\s@#]+)#\d{4}(?=\b|[\s,.:;!?)\]}"'”’]|$)/gu
const MARKDOWN_LINK_RE = /\[([^\]]+)\]\((?:[^()\s]+)\)/gu
const BLOCK_PREFIX_RE = /^(?:(?:#{1,6}|>)\s+|[-*+]\s+)/u
const MARKDOWN_UNDERLINE_EMPHASIS_RE = /(^|[^\p{L}\p{N}_])_{1,2}([^_]+?)_{1,2}(?=$|[^\p{L}\p{N}_])/gu
const LEADING_ANY_MENTION_RE = /^@[^\s@#]+(?=[\s,:;—–-]|$)[\s,:;—–-]*/u

export function formatTaskPreviewText(
  raw: string | null | undefined,
  participantNames?: readonly string[],
): string {
  const collapsed = (raw ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(BLOCK_PREFIX_RE, "")
    .replace(MARKDOWN_LINK_RE, "$1")
    .replace(MENTION_DISCRIMINATOR_RE, "$1@$2")
    .replace(/\s{2,}/g, " ")
    .trim()
  const names = participantNames?.map((n) => n.trim()).filter(Boolean)
  if (!collapsed || !names?.length) return collapsed

  const escapedNames = names.map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
  const leadingParticipant = new RegExp(`^@(?:${escapedNames})(?=[\\s,:;—–-]|$)[\\s,:;—–-]*`, "iu")

  let rest = collapsed
  const kept: string[] = []
  while (rest.length > 0) {
    const pMatch = rest.match(leadingParticipant)
    if (pMatch) {
      rest = rest.slice(pMatch[0].length)
      continue
    }
    const anyMatch = rest.match(LEADING_ANY_MENTION_RE)
    if (anyMatch) {
      kept.push(anyMatch[0].trim())
      rest = rest.slice(anyMatch[0].length)
      continue
    }
    break
  }
  return [...kept, rest].filter(Boolean).join(" ").trim() || collapsed
}

export function formatTaskTitle(
  task: Pick<BotTask, "title" | "participants">,
  participantNames?: readonly string[],
): string {
  return formatTaskPreviewText(task.title, participantNames ?? task.participants.map((p) => p.botName))
}

export function formatTaskPlainText(
  raw: string | null | undefined,
  participantNames?: readonly string[],
): string {
  return formatTaskPreviewText(raw, participantNames)
    .replace(MARKDOWN_UNDERLINE_EMPHASIS_RE, "$1$2")
    .replace(/[`*~]/g, "")
}

export function formatTaskBotLabel(participants: readonly Pick<BotTaskParticipant, "botName">[]): string {
  if (participants.length === 0) return ""
  if (participants.length === 1) return participants[0]!.botName
  return `${participants[0]!.botName} +${participants.length - 1}`
}

export function formatTaskBlockerLabel(blockers: readonly Pick<BotTaskBlocker, "name">[] | undefined): string {
  if (!blockers || blockers.length === 0) return ""
  const first = blockers[0]!.name
  return blockers.length === 1 ? first : `${first} +${blockers.length - 1}`
}

export function formatTaskBlockerTooltip(
  blockers: readonly Pick<BotTaskBlocker, "name">[] | undefined,
): string | undefined {
  if (!blockers || blockers.length === 0) return undefined
  return `Waiting on ${blockers.map((b) => b.name).join(", ")}`
}

export function formatTaskLocationLabel(
  task: Pick<BotTask, "channelName" | "channelType" | "participants">,
  serverName?: string | null,
): string {
  const pill = taskChannelPillMeta(task, serverName)
  if (task.channelType === "dm") return pill.label ? `DM · ${pill.label}` : "DM"
  if (pill.serverPrefix) return `${pill.serverPrefix} / ${pill.label}`
  return pill.showIcon ? `/ ${pill.label}` : pill.label
}

export function taskChannelPillMeta(
  task: Pick<BotTask, "channelName" | "channelType" | "participants">,
  serverName?: string | null,
): { showIcon: boolean; icon?: "channel" | "group"; serverPrefix?: string; label: string } {
  if (task.channelType === "work_thread") {
    return {
      showIcon: false,
      serverPrefix: "Workbench",
      label: task.channelName || "Work thread",
    }
  }
  if (task.channelType === "group_dm") {
    return {
      showIcon: true,
      icon: "group",
      serverPrefix: "Group",
      label: task.channelName || "Group chat",
    }
  }
  if (task.channelType === "dm") {
    return {
      showIcon: false,
      serverPrefix: "DM",
      label: task.channelName || `@${task.participants[0]?.botName ?? "Bot"}`,
    }
  }
  return {
    showIcon: true,
    ...(task.channelName ? { icon: "channel" as const } : {}),
    serverPrefix: serverName || undefined,
    label: task.channelName || "channel",
  }
}

type TaskTimelineItem<M extends Msg = Msg> =
  | { kind: "message"; id: string; createdAt: string; message: M; isSource: boolean }
  | { kind: "event"; id: string; createdAt: string; event: BotTaskEvent; actionLabel: string }

export function buildTaskDetailTimeline<M extends Msg = Msg>(
  sourceMessage: M | null,
  replies: readonly M[],
  events: readonly BotTaskEvent[],
): TaskTimelineItem<M>[] {
  const items: Array<{ item: TaskTimelineItem<M>; t: number; rank: number; id: string }> = []
  if (sourceMessage) {
    items.push({
      item: {
        kind: "message",
        id: `msg:${sourceMessage.id}`,
        createdAt: sourceMessage.createdAt ?? "",
        message: sourceMessage,
        isSource: true,
      },
      t: ts(sourceMessage.createdAt),
      rank: 0,
      id: sourceMessage.id,
    })
  }
  for (const m of replies) {
    if (sourceMessage && m.id === sourceMessage.id) continue
    items.push({
      item: {
        kind: "message",
        id: `msg:${m.id}`,
        createdAt: m.createdAt ?? "",
        message: m,
        isSource: false,
      },
      t: ts(m.createdAt),
      rank: 1,
      id: m.id,
    })
  }
  for (const e of events) {
    items.push({
      item: {
        kind: "event",
        id: `ev:${e.id}`,
        createdAt: e.createdAt,
        event: e,
        actionLabel: EVENT_LABELS[e.kind],
      },
      t: ts(e.createdAt),
      rank: 2,
      id: e.id,
    })
  }
  return items
    .sort((a, b) => {
      if (a.rank === 0) return -1
      if (b.rank === 0) return 1
      if (a.t !== b.t) return a.t - b.t
      if (a.item.createdAt !== b.item.createdAt) {
        return a.item.createdAt < b.item.createdAt ? -1 : 1
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
    .map((x) => x.item)
}
