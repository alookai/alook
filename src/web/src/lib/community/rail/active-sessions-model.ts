import type { BotCloneSummary, WorkProjectSummary, WorkThreadSummary } from "@alook/shared"
import { deriveBotRuntimeState } from "@/lib/community/bots/bot-activity-status"
import type { CommunityProfile } from "@/lib/community/models/people"

export type ActiveSessionsHeatTier = "warm" | "charged" | "astral" | "liftoff"
export type OwnedBotSessionInput = { id: string; isActive?: boolean }

export type ActiveSessionsSnapshot = {
  total: number
  tier: ActiveSessionsHeatTier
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
    projectName: string
    threads: Array<{ channelId: string; title: string }>
  }>
}

export const EMPTY_ACTIVE_SESSIONS_SNAPSHOT: ActiveSessionsSnapshot = Object.freeze({
  total: 0, tier: "warm", botGroups: [], workbenchGroups: [],
})

export const isCountableWorkThread = (t: Pick<WorkThreadSummary, "status" | "archivedAt">): boolean =>
  !t.archivedAt && t.status === "running"

export const resolveActiveSessionsHeatTier = (total: number): ActiveSessionsHeatTier =>
  total >= 20 ? "liftoff" : total >= 10 ? "astral" : total >= 4 ? "charged" : "warm"

export const resolveActiveSessionsAscent = (total: number): number =>
  total < 10 ? 0 : Math.min(1, (total - 10) / 10)

export const formatActiveSessionsCount = (total: number): string => {
  const safe = Math.max(0, Math.floor(total))
  return safe > 99 ? "99+" : String(safe)
}

export function buildActiveSessionsSnapshot(input: {
  ownedBots: readonly OwnedBotSessionInput[]
  profilesByUserId: ReadonlyMap<string, CommunityProfile>
  botClonesById: ReadonlyMap<string, readonly BotCloneSummary[]>
  workProjects: readonly WorkProjectSummary[]
  workThreads: readonly WorkThreadSummary[]
}): ActiveSessionsSnapshot {
  let total = 0
  const botGroups: ActiveSessionsSnapshot["botGroups"] = []

  for (const bot of input.ownedBots) {
    if (bot.isActive === false) continue
    const profile = input.profilesByUserId.get(bot.id)
    const runtime = deriveBotRuntimeState(profile)
    if (runtime.state === "offline") continue
    const tasks = (input.botClonesById.get(bot.id) ?? [])
      .filter((t) => t.status === "working")
      .sort((a, b) => (a.workingSince ?? a.createdAt).localeCompare(b.workingSince ?? b.createdAt) || a.id.localeCompare(b.id))
    if (!runtime.isWorking && tasks.length === 0) continue

    total += tasks.length + Number(runtime.isWorking)
    botGroups.push({
      botId: bot.id,
      name: profile?.name?.trim() || "Bot",
      avatar: profile?.avatar ?? null,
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
  const byProject = new Map<string, { projectKey: string; ungrouped: boolean; projectName: string; threads: Array<{ channelId: string; title: string; sortKey: string }> }>()

  for (const thread of input.workThreads) {
    if (!isCountableWorkThread(thread)) continue
    total += 1
    const projectName = thread.projectId ? projectNames.get(thread.projectId) : undefined
    const projectKey = projectName && thread.projectId ? thread.projectId : "ideas"
    let group = byProject.get(projectKey)
    if (!group) {
      group = { projectKey, ungrouped: !projectName, projectName: projectName ?? "Ideas", threads: [] }
      byProject.set(projectKey, group)
    }
    group.threads.push({ channelId: thread.channelId, title: thread.title.trim() || "New thread", sortKey: thread.lastMessageAt ?? thread.updatedAt })
  }

  const workbenchGroups = [...byProject.values()]
    .sort((a, b) => Number(a.ungrouped) - Number(b.ungrouped) || a.projectName.localeCompare(b.projectName))
    .map(({ projectKey, projectName, threads }) => ({
      projectKey,
      projectName,
      threads: threads.sort((a, b) => b.sortKey.localeCompare(a.sortKey) || a.channelId.localeCompare(b.channelId)).map(({ channelId, title }) => ({ channelId, title })),
    }))

  return { total, tier: resolveActiveSessionsHeatTier(total), botGroups, workbenchGroups }
}
