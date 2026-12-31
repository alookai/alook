import {
  LIVE_STATUS_MAX_LIVE_BOTS,
  buildLiveStatusSnapshot,
  formatLiveStatusRowCopy,
  hashLiveStatusSnapshot,
  isMobile,
  isTauri,
  isValidLiveStatusAvatarUrl,
  isValidLiveStatusDeepLink,
  tauriInvoke,
  type LiveStatusBotV1,
  type LiveStatusRowV1,
  type LiveStatusSnapshotV1,
} from "@alook/shared"
import {
  isTaskBlockedByViewer,
  type BotTask,
} from "@/lib/community/models/bot-task"
import type { ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { createCoalescedTauriInvoker } from "./tauri-coalesced-invoke"

const BOT_AVATAR_PATH_RE = /^\/api\/community\/bots\/([A-Za-z0-9_-]{1,128})\/avatar(?:\?v=([1-9]\d*))?$/

function normalizeLiveBotAvatarUrl(avatar: string | null | undefined): string | undefined {
  if (!avatar) return undefined
  if (isValidLiveStatusAvatarUrl(avatar)) return avatar
  const botMatch = BOT_AVATAR_PATH_RE.exec(avatar)
  if (!botMatch) return undefined
  const versionSuffix = botMatch[2] ? `?v=${botMatch[2]}` : ""
  const canonical = `/api/community/users/${botMatch[1]}/avatar${versionSuffix}`
  return isValidLiveStatusAvatarUrl(canonical) ? canonical : undefined
}

function parseTimestampMs(raw: string | null | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallbackMs
}

function buildTaskDeepLink(task: Pick<BotTask, "serverId" | "channelId" | "messageSeq">): string {
  const seqSuffix =
    typeof task.messageSeq === "number"
    && Number.isSafeInteger(task.messageSeq)
    && task.messageSeq > 0
      ? `?seq=${task.messageSeq}`
      : ""
  const candidate = task.serverId
    ? `/c/channels/${task.serverId}/${task.channelId}${seqSuffix}`
    : `/c/me/${task.channelId}${seqSuffix}`
  return isValidLiveStatusDeepLink(candidate) ? candidate : "/c/me/bots"
}

export type ForegroundLiveStatusInput = {
  viewerUserId: string
  activeSessions: ActiveSessionsSnapshot
  tasks: readonly BotTask[]
  revision?: number
  updatedAtMs?: number
}

export function projectForegroundLiveStatusSnapshot(
  input: ForegroundLiveStatusInput,
): LiveStatusSnapshotV1 {
  const updatedAtMs =
    typeof input.updatedAtMs === "number" && Number.isSafeInteger(input.updatedAtMs) && input.updatedAtMs > 0
      ? input.updatedAtMs
      : 1
  const revision =
    typeof input.revision === "number" && Number.isSafeInteger(input.revision) && input.revision > 0
      ? input.revision
      : 1

  const liveCount = Math.max(0, Math.floor(input.activeSessions.total))
  const liveBots: LiveStatusBotV1[] = input.activeSessions.botGroups
    .slice(0, LIVE_STATUS_MAX_LIVE_BOTS)
    .map((group) => {
      const avatarUrl = normalizeLiveBotAvatarUrl(group.avatar)
      return {
        id: group.botId,
        name: group.name,
        ...(avatarUrl ? { avatarUrl } : {}),
      }
    })

  let activeTasksCount = 0
  let needsYouCount = 0
  let blockedOtherCount = 0
  let holdTasksCount = 0
  const taskRows: LiveStatusRowV1[] = []

  for (const task of input.tasks) {
    if (task.status === "done") continue
    if (task.status === "hold") {
      holdTasksCount += 1
      continue
    }
    const isNeedsYou = isTaskBlockedByViewer(task, input.viewerUserId)
    const isBlockedOther = task.status === "blocked" && !isNeedsYou
    const taskUpdatedAtMs = parseTimestampMs(task.updatedAt, updatedAtMs)
    const botNames = task.participants.map((p) => p.botName)
    const copy = formatLiveStatusRowCopy({
      kind: isNeedsYou ? "needs_you" : isBlockedOther ? "blocked" : "running",
      botNames,
      note: task.latestNote,
    })
    const deepLink = buildTaskDeepLink(task)

    if (isNeedsYou) {
      needsYouCount += 1
      taskRows.push({
        kind: "needs_you",
        title: copy.title,
        subtitle: copy.subtitle,
        deepLink,
        accent: "amber",
        updatedAtMs: taskUpdatedAtMs,
      })
    } else if (isBlockedOther) {
      activeTasksCount += 1
      blockedOtherCount += 1
      taskRows.push({
        kind: "task",
        title: copy.title,
        subtitle: copy.subtitle,
        deepLink,
        accent: "neutral",
        updatedAtMs: taskUpdatedAtMs,
      })
    } else {
      activeTasksCount += 1
      taskRows.push({
        kind: "task",
        title: copy.title,
        subtitle: copy.subtitle,
        deepLink,
        accent: "green",
        updatedAtMs: taskUpdatedAtMs,
      })
    }
  }

  taskRows.sort((a, b) => {
    const rankDiff = (a.kind === "needs_you" ? 0 : 1) - (b.kind === "needs_you" ? 0 : 1)
    return rankDiff || b.updatedAtMs - a.updatedAtMs
  })

  const hasTasks = activeTasksCount > 0 || needsYouCount > 0
  const items: LiveStatusRowV1[] = hasTasks
    ? taskRows
    : input.activeSessions.botGroups.map((group) => {
        const sessions = group.tasks.length + Number(group.isWorking)
        const copy = formatLiveStatusRowCopy({
          kind: "live_bot",
          botNames: [group.name],
          activeSessions: sessions,
        })
        return {
          kind: "live_bot" as const,
          title: copy.title,
          subtitle: copy.subtitle,
          deepLink: "/c/me/bots",
          accent: "green" as const,
          updatedAtMs,
        }
      })

  return buildLiveStatusSnapshot({
    revision,
    updatedAtMs,
    liveCount,
    activeTasksCount,
    needsYouCount,
    blockedOtherCount,
    holdTasksCount,
    liveBots,
    items,
  })
}

const enqueueLiveStatusSync = createCoalescedTauriInvoker<
  { viewerUserId: string; snapshot: LiveStatusSnapshotV1 },
  { revision: number }
>({
  createExtra: () => ({ revision: 0 }),
  deliver: async (next, state) => {
    state.revision += 1
    const payloadSnapshot: LiveStatusSnapshotV1 = {
      ...next.snapshot,
      revision: Math.max(next.snapshot.revision, state.revision),
      updatedAtMs: Date.now(),
    }
    await tauriInvoke("mobile_live_status_sync", {
      viewerUserId: next.viewerUserId,
      snapshot: payloadSnapshot,
    })
  },
})

export async function syncMobileLiveStatus(
  viewerUserId: string,
  snapshot: LiveStatusSnapshotV1,
  options?: { force?: boolean },
): Promise<void> {
  if (!isTauri() || !isMobile()) return
  const key = `${viewerUserId}:${hashLiveStatusSnapshot(snapshot)}`
  await enqueueLiveStatusSync({ viewerUserId, snapshot }, key, Boolean(options?.force))
}

export async function clearMobileLiveStatus(viewerUserId = ""): Promise<void> {
  const ended = buildLiveStatusSnapshot({
    revision: 1,
    updatedAtMs: Date.now(),
    liveCount: 0,
    activeTasksCount: 0,
    needsYouCount: 0,
  })
  await syncMobileLiveStatus(viewerUserId, ended, { force: true })
}

export async function openMobileLiveStatusSettings(): Promise<boolean> {
  if (!isTauri() || !isMobile()) return false
  try {
    await tauriInvoke("mobile_live_status_open_settings")
    return true
  } catch {
    return false
  }
}
