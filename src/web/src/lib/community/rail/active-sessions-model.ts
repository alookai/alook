import type {
  BotCloneSummary,
  WorkProjectSummary,
  WorkThreadStatus,
  WorkThreadSummary,
} from "@alook/shared"
import {
  applyLiveBotRuntimeToProfile,
  deriveBotRuntimeState,
} from "@/lib/community/bots/bot-activity-status"
import type { CommunityProfile, Presence } from "@/lib/community/models/people"

export type ActiveSessionsHeatTier = "warm" | "charged" | "overdrive"

export type OwnedBotSessionInput = {
  id: string
  isActive?: boolean
  name?: string
  image?: string | null
  avatarVersion?: number
  presence?: Presence
  statusEmoji?: string | null
  statusText?: string | null
}

type ActiveSessionBotGroup = {
  botId: string
  name: string
  avatar: string | null
  isWorking: boolean
  statusEmoji: string | null
  statusText: string
  tasks: BotCloneSummary[]
}

type ActiveSessionWorkThreadItem = {
  channelId: string
  title: string
  status: WorkThreadStatus
  sortKey: string
}

type ActiveSessionWorkProjectGroup = {
  projectKey: string
  projectId: string | null
  projectName: string
  threads: ActiveSessionWorkThreadItem[]
}

export type ActiveSessionsSnapshot = {
  total: number
  tier: ActiveSessionsHeatTier
  workingBotCount: number
  workingTaskCount: number
  runningWorkThreadCount: number
  botGroups: ActiveSessionBotGroup[]
  workbenchGroups: ActiveSessionWorkProjectGroup[]
}

export const EMPTY_ACTIVE_SESSIONS_SNAPSHOT: ActiveSessionsSnapshot = Object.freeze({
  total: 0,
  tier: "warm",
  workingBotCount: 0,
  workingTaskCount: 0,
  runningWorkThreadCount: 0,
  botGroups: [],
  workbenchGroups: [],
})

export function isCountableWorkThread(
  thread: Pick<WorkThreadSummary, "status" | "archivedAt">,
): boolean {
  return !thread.archivedAt && thread.status === "running"
}

export function resolveActiveSessionsHeatTier(total: number): ActiveSessionsHeatTier {
  if (total >= 6) return "overdrive"
  if (total >= 3) return "charged"
  return "warm"
}

export function formatActiveSessionsCount(total: number): string {
  const safe = Math.max(0, Math.floor(total))
  return safe > 99 ? "99+" : String(safe)
}

export function buildActiveSessionsSnapshot({
  ownedBots,
  profilesByUserId,
  presenceByUserId,
  botActivityById,
  botClonesById,
  workProjects,
  workThreads,
}: {
  ownedBots: readonly OwnedBotSessionInput[]
  profilesByUserId: ReadonlyMap<string, CommunityProfile>
  presenceByUserId: ReadonlyMap<string, Presence>
  botActivityById: ReadonlyMap<string, { statusEmoji: string | null; statusText: string | null } | null>
  botClonesById: ReadonlyMap<string, readonly BotCloneSummary[]>
  workProjects: readonly WorkProjectSummary[]
  workThreads: readonly WorkThreadSummary[]
}): ActiveSessionsSnapshot {
  let workingBotCount = 0
  let workingTaskCount = 0
  const botGroups: ActiveSessionBotGroup[] = []

  for (const bot of ownedBots) {
    if (bot.isActive === false) continue
    const fallbackProfile: CommunityProfile | undefined = profilesByUserId.get(bot.id) ?? (
      bot.name || bot.presence || bot.statusEmoji || bot.statusText
        ? {
            id: bot.id,
            name: bot.name,
            avatar: bot.image ?? null,
            avatarVersion: bot.avatarVersion,
            presence: bot.presence,
            statusEmoji: bot.statusEmoji ?? null,
            statusText: bot.statusText ?? null,
          }
        : undefined
    )
    const livePresence = presenceByUserId.get(bot.id)
    const effectiveProfile = applyLiveBotRuntimeToProfile(
      fallbackProfile,
      bot.id,
      livePresence,
      botActivityById.get(bot.id),
    )
    const runtimeState = deriveBotRuntimeState(
      effectiveProfile,
      livePresence ?? effectiveProfile?.presence ?? bot.presence,
    )
    const workingTasks = (botClonesById.get(bot.id) ?? [])
      .filter((task) => task.status === "working")
      .sort((a, b) => (a.workingSince ?? a.createdAt).localeCompare(b.workingSince ?? b.createdAt) || a.id.localeCompare(b.id))

    if (!runtimeState.isWorking && workingTasks.length === 0) continue
    if (runtimeState.isWorking) workingBotCount += 1
    workingTaskCount += workingTasks.length

    botGroups.push({
      botId: bot.id,
      name: effectiveProfile?.name?.trim() || bot.name?.trim() || "Bot",
      avatar: effectiveProfile?.avatar ?? bot.image ?? null,
      isWorking: runtimeState.isWorking,
      statusEmoji: runtimeState.statusEmoji?.trim() || null,
      statusText: runtimeState.statusText?.trim() || "Working",
      tasks: workingTasks,
    })
  }

  botGroups.sort((a, b) => (
    (b.tasks.length + Number(b.isWorking)) - (a.tasks.length + Number(a.isWorking))
    || Number(b.isWorking) - Number(a.isWorking)
    || a.name.localeCompare(b.name)
  ))

  const projectNameById = new Map(workProjects.map((p) => [p.id, p.name]))
  const threadsByProject = new Map<string, ActiveSessionWorkProjectGroup>()
  let runningWorkThreadCount = 0

  for (const thread of workThreads) {
    if (!isCountableWorkThread(thread)) continue
    runningWorkThreadCount += 1

    const resolvedName = thread.projectId ? projectNameById.get(thread.projectId) : undefined
    const projectId = resolvedName ? thread.projectId : null
    const projectKey = projectId ?? "ideas"
    let group = threadsByProject.get(projectKey)
    if (!group) {
      group = { projectKey, projectId, projectName: resolvedName ?? "Ideas", threads: [] }
      threadsByProject.set(projectKey, group)
    }
    group.threads.push({
      channelId: thread.channelId,
      title: thread.title.trim() || "New thread",
      status: thread.status,
      sortKey: thread.lastMessageAt ?? thread.updatedAt,
    })
  }

  const workbenchGroups = [...threadsByProject.values()]
    .map((group) => ({
      ...group,
      threads: group.threads.sort(
        (a, b) => b.sortKey.localeCompare(a.sortKey) || a.channelId.localeCompare(b.channelId),
      ),
    }))
    .sort((a, b) => (
      Number(a.projectId === null) - Number(b.projectId === null)
      || a.projectName.localeCompare(b.projectName)
    ))

  const total = workingBotCount + workingTaskCount + runningWorkThreadCount
  return {
    total,
    tier: resolveActiveSessionsHeatTier(total),
    workingBotCount,
    workingTaskCount,
    runningWorkThreadCount,
    botGroups,
    workbenchGroups,
  }
}
