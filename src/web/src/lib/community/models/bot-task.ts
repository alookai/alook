import * as msgs from "#paraglide/messages"
import {
  messagePreviewCoreText,
  sanitizeInlinePreviewMarkup,
  type BotTaskEventKind,
} from "@alook/shared"
import type { Msg } from "@/lib/community/models/message"

export type BotTaskStatus = "blocked" | "running" | "hold" | "done"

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
  holdBy?: readonly BotTaskBlocker[]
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
  holdBy?: readonly BotTaskBlocker[]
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
  author?: BotTaskBlocker
  status: BotTaskStatus
  latestNote?: string | null
  blockedBy?: readonly BotTaskBlocker[]
  holdBy?: readonly BotTaskBlocker[]
  updatedAt: string
  createdAt: string
  participants: readonly BotTaskParticipant[]
}

export type BotTaskOverviewGroupKey = "blocked_by_you" | "blocked" | "running" | "hold"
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

const EVENT_LABEL_GETTERS: Record<BotTaskEventKind, () => string> = {
  marked: msgs.community_bots_task_event_started,
  blocked: msgs.community_bots_task_event_blocked,
  hold: msgs.community_bots_task_event_hold,
  resumed: msgs.community_bots_task_event_resumed,
  done: msgs.community_bots_task_event_finished,
  progress: msgs.community_bots_task_event_progress,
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

export function isTaskBlockedByViewer(
  task: Pick<BotTask, "status" | "blockedBy">,
  viewerUserId?: string | null,
): boolean {
  return Boolean(
    viewerUserId
    && task.status === "blocked"
    && task.blockedBy?.some((b) => b.id === viewerUserId),
  )
}

export function optimisticallyUnblockBotTaskForUser(
  task: BotTask,
  userId?: string | null,
): BotTask | null {
  if (!userId || task.status !== "blocked") return null
  let participantChanged = false
  const nextParticipants = task.participants.map((p) => {
    if (p.status !== "blocked" || !p.blockedBy?.some((b) => b.id === userId)) return p
    participantChanged = true
    const remaining = p.blockedBy.filter((b) => b.id !== userId)
    if (remaining.length > 0) return { ...p, blockedBy: remaining }
    const { blockedBy: _cleared, ...rest } = p
    return { ...rest, status: "running" as const }
  })

  if (!participantChanged) {
    if (!task.blockedBy?.some((b) => b.id === userId)) return null
    const remaining = task.blockedBy.filter((b) => b.id !== userId)
    if (remaining.length > 0) return { ...task, blockedBy: remaining }
    const fallbackParticipants = task.participants.map((p) => {
      if (p.status !== "blocked" || p.blockedBy?.length) return p
      const { blockedBy: _cleared, ...rest } = p
      return { ...rest, status: "running" as const }
    })
    const { blockedBy: _cleared, ...rest } = task
    return { ...rest, status: "running", participants: fallbackParticipants }
  }

  const nextStatus: BotTaskStatus = nextParticipants.some((p) => p.status === "blocked")
    ? "blocked"
    : "running"

  if (nextStatus !== "blocked") {
    const { blockedBy: _cleared, ...rest } = task
    return { ...rest, status: nextStatus, participants: nextParticipants }
  }

  const seen = new Set<string>()
  const nextBlockedBy: BotTaskBlocker[] = []
  for (const p of nextParticipants) {
    if (p.status !== "blocked" || !p.blockedBy?.length) continue
    for (const b of p.blockedBy) {
      if (seen.has(b.id)) continue
      seen.add(b.id)
      nextBlockedBy.push(b)
    }
  }
  const { blockedBy: _prevBlockedBy, ...rest } = task
  return {
    ...rest,
    status: "blocked",
    ...(nextBlockedBy.length > 0 ? { blockedBy: nextBlockedBy } : {}),
    participants: nextParticipants,
  }
}

export function groupTasksByPriority(
  tasks: readonly BotTask[],
  viewerUserId?: string | null,
): Array<{ key: BotTaskOverviewGroupKey; tasks: BotTask[] }> {
  const blockedByYou: BotTask[] = []
  const blocked: BotTask[] = []
  const running: BotTask[] = []
  const hold: BotTask[] = []
  for (const task of tasks) {
    if (task.status === "done") continue
    if (task.status === "blocked") {
      if (isTaskBlockedByViewer(task, viewerUserId)) blockedByYou.push(task)
      else blocked.push(task)
    } else if (task.status === "hold") {
      hold.push(task)
    } else {
      running.push(task)
    }
  }
  const byUpdatedDesc = (a: BotTask, b: BotTask) => ts(b.updatedAt) - ts(a.updatedAt)
  return [
    { key: "blocked_by_you", tasks: blockedByYou.sort(byUpdatedDesc) },
    { key: "blocked", tasks: blocked.sort(byUpdatedDesc) },
    { key: "running", tasks: running.sort(byUpdatedDesc) },
    { key: "hold", tasks: hold.sort(byUpdatedDesc) },
  ]
}

const LEADING_ANY_MENTION_RE = /^@[^\s@#]+(?=[\s,:;—–-]|$)[\s,:;—–-]*/u

export function formatTaskPreviewText(
  raw: string | null | undefined,
  participantNames?: readonly string[],
): string {
  const collapsed = sanitizeInlinePreviewMarkup(raw)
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
  return messagePreviewCoreText({ content: formatTaskPreviewText(raw, participantNames) })
}

export function formatTaskBotLabel(participants: readonly Pick<BotTaskParticipant, "botName">[]): string {
  if (participants.length === 0) return ""
  if (participants.length === 1) return participants[0]!.botName
  return `${participants[0]!.botName} +${participants.length - 1}`
}

function blockerNames(blockers: readonly Pick<BotTaskBlocker, "name">[] | undefined): string[] {
  return blockers ? blockers.map((b) => b.name.trim()).filter(Boolean) : []
}

export function formatTaskBlockerLabel(
  blockers: readonly Pick<BotTaskBlocker, "name">[] | undefined,
): string {
  const names = blockerNames(blockers)
  if (names.length === 0) return ""
  return names.length === 1 ? names[0]! : `${names[0]!} +${names.length - 1}`
}

export function formatTaskBlockerTooltip(
  blockers: readonly Pick<BotTaskBlocker, "name">[] | undefined,
  prefix?: string,
): string | undefined {
  const names = blockerNames(blockers)
  if (names.length === 0) return undefined
  const joined = names.join(", ")
  if (!prefix) return msgs.community_bots_tasks_waiting_on_target({ target: joined })
  const label = `${prefix[0]!.toUpperCase()}${prefix.slice(1)}`
  return `${label} ${joined}`
}

export function formatTaskHolderTooltip(
  holders: readonly Pick<BotTaskBlocker, "name">[] | undefined,
): string | undefined {
  const names = blockerNames(holders)
  if (names.length === 0) return undefined
  return msgs.community_bots_tasks_held_by_target({ target: names.join(", ") })
}

export function formatTaskLocationLabel(
  task: Pick<BotTask, "channelName" | "channelType" | "participants">,
  serverName?: string | null,
): string {
  const pill = taskChannelPillMeta(task, serverName)
  if (task.channelType === "dm") {
    const dmLabel = msgs.community_shell_quick_switcher_kind_dm()
    return pill.label ? `${dmLabel} · ${pill.label}` : dmLabel
  }
  if (pill.serverPrefix) return `${pill.serverPrefix} / ${pill.label}`
  return pill.showIcon ? `/ ${pill.label}` : pill.label
}

export function taskChannelPillMeta(
  task: Pick<BotTask, "channelName" | "channelType" | "participants">,
  serverName?: string | null,
): { showIcon: boolean; icon?: "channel" | "group"; serverPrefix?: string; label: string } {
  if (task.channelType === "group_dm") {
    return {
      showIcon: true,
      icon: "group",
      serverPrefix: msgs.community_shell_quick_switcher_kind_group(),
      label: task.channelName || msgs.community_shell_inbox_group_chat(),
    }
  }
  if (task.channelType === "dm") {
    return {
      showIcon: false,
      serverPrefix: msgs.community_shell_quick_switcher_kind_dm(),
      label: task.channelName || `@${task.participants[0]?.botName ?? msgs.community_bots_privacy_bot_label()}`,
    }
  }
  return {
    showIcon: true,
    ...(task.channelName ? { icon: "channel" as const } : {}),
    serverPrefix: serverName || undefined,
    label: task.channelName || msgs.community_bots_task_channel_fallback(),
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
        actionLabel: EVENT_LABEL_GETTERS[e.kind](),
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
