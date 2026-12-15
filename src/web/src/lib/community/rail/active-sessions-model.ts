import type { BotCloneSummary, WorkProjectSummary, WorkThreadStatus, WorkThreadSummary } from "@alook/shared"
import { applyLiveBotRuntimeToProfile, deriveBotRuntimeState } from "@/lib/community/bots/bot-activity-status"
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

export type ActiveSessionsSnapshot = {
  total: number
  tier: ActiveSessionsHeatTier
  workingBotCount: number
  workingTaskCount: number
  runningWorkThreadCount: number
  botGroups: Array<{
    botId: string
    name: string
    avatar: string | null
    isWorking: boolean
    statusEmoji: string | null
    statusText: string
    tasks: BotCloneSummary[]
  }>
  workbenchGroups: Array<{
    projectKey: string
    projectId: string | null
    projectName: string
    threads: Array<{ channelId: string; title: string; status: WorkThreadStatus; sortKey: string }>
  }>
}

export const EMPTY_ACTIVE_SESSIONS_SNAPSHOT: ActiveSessionsSnapshot = Object.freeze({
  total: 0, tier: "warm", workingBotCount: 0, workingTaskCount: 0, runningWorkThreadCount: 0, botGroups: [], workbenchGroups: [],
})

export const isCountableWorkThread = (t: Pick<WorkThreadSummary, "status" | "archivedAt">): boolean =>
  !t.archivedAt && t.status === "running"

export const resolveActiveSessionsHeatTier = (total: number): ActiveSessionsHeatTier =>
  total >= 6 ? "overdrive" : total >= 3 ? "charged" : "warm"

export const formatActiveSessionsCount = (total: number): string => {
  const safe = Math.max(0, Math.floor(total))
  return safe > 99 ? "99+" : String(safe)
}

export function buildActiveSessionsSnapshot(input: {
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
  const botGroups: ActiveSessionsSnapshot["botGroups"] = []

  for (const bot of input.ownedBots) {
    if (bot.isActive === false) continue
    const fallback: CommunityProfile | undefined = input.profilesByUserId.get(bot.id) ?? (
      bot.name || bot.presence || bot.statusEmoji || bot.statusText
        ? { id: bot.id, name: bot.name, avatar: bot.image ?? null, avatarVersion: bot.avatarVersion, presence: bot.presence, statusEmoji: bot.statusEmoji ?? null, statusText: bot.statusText ?? null }
        : undefined
    )
    const livePresence = input.presenceByUserId.get(bot.id)
    const profile = applyLiveBotRuntimeToProfile(fallback, bot.id, livePresence, input.botActivityById.get(bot.id))
    const runtime = deriveBotRuntimeState(profile, livePresence ?? profile?.presence ?? bot.presence)
    const tasks = (input.botClonesById.get(bot.id) ?? [])
      .filter((t) => t.status === "working")
      .sort((a, b) => (a.workingSince ?? a.createdAt).localeCompare(b.workingSince ?? b.createdAt) || a.id.localeCompare(b.id))

    if (!runtime.isWorking && tasks.length === 0) continue
    if (runtime.isWorking) workingBotCount += 1
    workingTaskCount += tasks.length
    botGroups.push({
      botId: bot.id,
      name: profile?.name?.trim() || bot.name?.trim() || "Bot",
      avatar: profile?.avatar ?? bot.image ?? null,
      isWorking: runtime.isWorking,
      statusEmoji: runtime.statusEmoji?.trim() || null,
      statusText: runtime.statusText?.trim() || "Working",
      tasks,
    })
  }

  botGroups.sort((a, b) =>
    (b.tasks.length + Number(b.isWorking)) - (a.tasks.length + Number(a.isWorking))
    || Number(b.isWorking) - Number(a.isWorking)
    || a.name.localeCompare(b.name),
  )

  const projectNames = new Map(input.workProjects.map((p) => [p.id, p.name]))
  const byProject = new Map<string, ActiveSessionsSnapshot["workbenchGroups"][number]>()
  let runningWorkThreadCount = 0

  for (const thread of input.workThreads) {
    if (!isCountableWorkThread(thread)) continue
    runningWorkThreadCount += 1
    const projectName = thread.projectId ? projectNames.get(thread.projectId) : undefined
    const projectId = projectName ? thread.projectId : null
    const projectKey = projectId ?? "ideas"
    let group = byProject.get(projectKey)
    if (!group) {
      group = { projectKey, projectId, projectName: projectName ?? "Ideas", threads: [] }
      byProject.set(projectKey, group)
    }
    group.threads.push({ channelId: thread.channelId, title: thread.title.trim() || "New thread", status: thread.status, sortKey: thread.lastMessageAt ?? thread.updatedAt })
  }

  const workbenchGroups = [...byProject.values()]
    .map((g) => ({ ...g, threads: g.threads.sort((a, b) => b.sortKey.localeCompare(a.sortKey) || a.channelId.localeCompare(b.channelId)) }))
    .sort((a, b) => Number(a.projectId === null) - Number(b.projectId === null) || a.projectName.localeCompare(b.projectName))

  const total = workingBotCount + workingTaskCount + runningWorkThreadCount
  return { total, tier: resolveActiveSessionsHeatTier(total), workingBotCount, workingTaskCount, runningWorkThreadCount, botGroups, workbenchGroups }
}
