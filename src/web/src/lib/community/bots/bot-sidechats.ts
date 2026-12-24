import type { BotCloneSummary, BotSidechatCreateRequest } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"

export type BotSidechatCreateResponse = {
  channelId: string
  channelRef: string
  parentChannelId: string
  parentMessageId: string
  openerSeq: number
  name: string
  cloneId: string | null
  machineOnline: boolean
}

export type PersistedSidechatThread = {
  id: string
  name?: string | null
  archived?: boolean
  lastMessageAt?: string | null
  createdAt?: string | null
}

export type BotSidechatItem = {
  key: string
  rowId: string
  channelId: string | null
  cloneId: string | null
  title: string
  status: "working" | "idle"
  unread: boolean
  backend?: string | null
  model?: string | null
  activityAt: string
}

const DEFAULT_SIDECHAT_TITLE = "Sidechat"

export async function createBotSidechat(
  botId: string,
  body: BotSidechatCreateRequest = {},
  options?: { signal?: AbortSignal },
): Promise<BotSidechatCreateResponse> {
  return apiFetch<BotSidechatCreateResponse>(
    `/api/community/bots/${encodeURIComponent(botId)}/sidechats`,
    {
      method: "POST",
      body: JSON.stringify(body),
      ...(options?.signal ? { signal: options.signal } : {}),
    },
  )
}

export function botSidechatItemFromLiveTask(
  task: BotCloneSummary,
  unreadChannelIds?: ReadonlySet<string>,
): BotSidechatItem {
  const channelId = task.dmChannelId?.trim() || null
  return {
    key: channelId ?? task.id,
    rowId: task.id,
    channelId,
    cloneId: task.id,
    title: task.purpose.trim() || DEFAULT_SIDECHAT_TITLE,
    status: task.status,
    unread: Boolean(channelId && unreadChannelIds?.has(channelId)),
    backend: task.backend ?? null,
    model: task.model ?? null,
    activityAt: task.workingSince ?? task.createdAt ?? "",
  }
}

function compareDesc(left: string, right: string): number {
  if (left === right) return 0
  return right > left ? 1 : -1
}

export function mergeBotSidechats({
  liveTasks,
  persistedThreads,
  unreadChannelIds,
}: {
  liveTasks: readonly BotCloneSummary[]
  persistedThreads: readonly PersistedSidechatThread[]
  unreadChannelIds?: ReadonlySet<string>
}): BotSidechatItem[] {
  const threadById = new Map<string, PersistedSidechatThread>()
  for (const thread of persistedThreads) {
    if (thread.archived) continue
    if (!threadById.has(thread.id)) {
      threadById.set(thread.id, thread)
    }
  }

  // Deduplicate live tasks that reference the same materialized channelId (working wins).
  const dedupedLiveTasks: BotCloneSummary[] = []
  const indexByChannelId = new Map<string, number>()
  for (const task of liveTasks) {
    const channelId = task.dmChannelId?.trim() || null
    if (!channelId) {
      dedupedLiveTasks.push(task)
      continue
    }
    const existingIndex = indexByChannelId.get(channelId)
    if (existingIndex === undefined) {
      indexByChannelId.set(channelId, dedupedLiveTasks.length)
      dedupedLiveTasks.push(task)
    } else if (dedupedLiveTasks[existingIndex]!.status !== "working" && task.status === "working") {
      dedupedLiveTasks[existingIndex] = task
    }
  }

  const matchedChannelIds = new Set<string>()
  const liveItems: BotSidechatItem[] = dedupedLiveTasks.map((task) => {
    const channelId = task.dmChannelId?.trim() || null
    const thread = channelId ? threadById.get(channelId) : undefined
    if (thread) matchedChannelIds.add(thread.id)
    const threadTitle = thread?.name?.trim() || ""
    const taskTitle = task.purpose.trim()
    const title = thread
      ? (threadTitle || taskTitle || DEFAULT_SIDECHAT_TITLE)
      : (taskTitle || DEFAULT_SIDECHAT_TITLE)
    return {
      key: channelId ?? task.id,
      rowId: task.id,
      channelId,
      cloneId: task.id,
      title,
      status: task.status,
      unread: Boolean(channelId && unreadChannelIds?.has(channelId)),
      backend: task.backend ?? null,
      model: task.model ?? null,
      activityAt: task.workingSince ?? thread?.lastMessageAt ?? thread?.createdAt ?? task.createdAt ?? "",
    }
  })

  const historicalItems: BotSidechatItem[] = []
  for (const thread of threadById.values()) {
    if (matchedChannelIds.has(thread.id)) continue
    historicalItems.push({
      key: thread.id,
      rowId: thread.id,
      channelId: thread.id,
      cloneId: null,
      title: thread.name?.trim() || DEFAULT_SIDECHAT_TITLE,
      status: "idle",
      unread: Boolean(unreadChannelIds?.has(thread.id)),
      backend: null,
      model: null,
      activityAt: thread.lastMessageAt ?? thread.createdAt ?? "",
    })
  }

  historicalItems.sort(
    (left, right) => compareDesc(left.activityAt, right.activityAt) || compareDesc(left.rowId, right.rowId),
  )

  return [...liveItems, ...historicalItems]
}
