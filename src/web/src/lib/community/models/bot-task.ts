import type { BotTaskEventKind } from "@alook/shared"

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

export function countOpenBotTasks(tasks: readonly BotTask[] | undefined): number {
  if (!tasks?.length) return 0
  let count = 0
  for (const task of tasks) if (task.status !== "done") count += 1
  return count
}
