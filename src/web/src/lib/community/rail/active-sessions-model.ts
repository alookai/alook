import {
  currentModelObservation,
  type BotCloneSummary,
  type OwnedBotRuntimeEntry,
  type ReasoningEffort,
  type StoredModelObservation,
  type WorkProjectSummary,
  type WorkThreadSummary,
} from "@alook/shared"
import { resolveKnownModelLogoProvider } from "@/lib/community/bots/model-logo-provider"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import type { CommunityProfile } from "@/lib/community/models/people"

export type ActiveSessionsHeatTier = "warm" | "charged" | "astral" | "liftoff"
export type ActiveSessionsComboBand = "calm" | "charged" | "ignition" | "solar" | "surge" | "supercharge" | "liftoff"
export type OwnedBotSessionInput = {
  id: string
  isActive?: boolean
  runtime?: string | null
  modelName?: string | null
  modelObservation?: StoredModelObservation
  reasoningEffort?: ReasoningEffort | null
  machineId?: string
  runtimeConfigRevision?: number
}
export type ActiveSessionsWorkThreadInput = Pick<
  WorkThreadSummary,
  "channelId" | "title" | "projectId" | "status" | "archivedAt" | "updatedAt" | "lastMessageAt"
> & {
  projectName?: string | null
  runtime?: string | null
  model?: string | null
}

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
    modelProvider?: string | null
    modelLabel?: string | null
    tasks: BotCloneSummary[]
  }>
  workbenchGroups: Array<{
    projectKey: string
    projectName: string
    threads: Array<{
      channelId: string
      title: string
      modelProvider?: string | null
      modelLabel?: string | null
    }>
  }>
}

export const EMPTY_ACTIVE_SESSIONS_SNAPSHOT: ActiveSessionsSnapshot = Object.freeze({
  total: 0, tier: "warm", botGroups: [], workbenchGroups: [],
})

export const isCountableWorkThread = (t: Pick<WorkThreadSummary, "status" | "archivedAt">): boolean =>
  !t.archivedAt && t.status === "running"

export const resolveActiveSessionsHeatTier = (total: number): ActiveSessionsHeatTier =>
  total >= 20 ? "liftoff" : total >= 9 ? "astral" : total >= 4 ? "charged" : "warm"

export const resolveActiveSessionsComboBand = (total: number): ActiveSessionsComboBand =>
  total >= 20 ? "liftoff"
    : total >= 18 ? "supercharge"
      : total >= 15 ? "surge"
        : total >= 12 ? "solar"
          : total >= 9 ? "ignition"
            : total >= 4 ? "charged"
              : "calm"

export const resolveActiveSessionsAscent = (total: number): number =>
  total < 9 ? 0 : Math.min(1, (total - 9) / 11)

export const formatActiveSessionsCount = (total: number): string => {
  const safe = Math.max(0, Math.floor(total))
  return safe > 99 ? "99+" : String(safe)
}

const resolveModelMeta = (model: string | null | undefined, runtime: string | null | undefined) => ({
  modelProvider: resolveKnownModelLogoProvider(model, runtime),
  modelLabel: model?.trim() || (runtime ? runtimeLabel(runtime) : null),
})

export function buildActiveSessionsSnapshot(input: {
  ownedBots: readonly OwnedBotSessionInput[]
  profilesByUserId: ReadonlyMap<string, CommunityProfile>
  botRuntimeById: ReadonlyMap<string, OwnedBotRuntimeEntry>
  workProjects: readonly WorkProjectSummary[]
  workThreads: readonly ActiveSessionsWorkThreadInput[]
}): ActiveSessionsSnapshot {
  let total = 0
  const botGroups: ActiveSessionsSnapshot["botGroups"] = []

  for (const bot of input.ownedBots) {
    if (bot.isActive === false) continue
    const runtime = input.botRuntimeById.get(bot.id)
    if (!runtime || !runtime.online || runtime.state === "offline") continue
    const isWorking = runtime.state === "working"
    const tasks = runtime.clones
      .filter((t) => t.status === "working")
      .sort((a, b) => (a.workingSince ?? a.createdAt).localeCompare(b.workingSince ?? b.createdAt) || a.id.localeCompare(b.id))
    if (!isWorking && tasks.length === 0) continue

    const profile = input.profilesByUserId.get(bot.id)
    const botRuntime = bot.runtime ?? profile?.botRuntime ?? null
    const observedModel = bot.machineId && bot.runtime && bot.runtimeConfigRevision !== undefined
      ? currentModelObservation(
          {
            id: bot.id,
            machineId: bot.machineId,
            runtime: bot.runtime,
            runtimeConfigRevision: bot.runtimeConfigRevision,
            modelName: bot.modelName ?? null,
            ...(bot.reasoningEffort !== undefined ? { reasoningEffort: bot.reasoningEffort } : {}),
          },
          bot.modelObservation,
        )?.model
      : undefined
    const activeModel = observedModel ?? bot.modelName ?? null
    total += tasks.length + Number(isWorking)
    botGroups.push({
      botId: bot.id,
      name: profile?.name?.trim() || "Bot",
      avatar: profile?.avatar ?? null,
      isWorking,
      statusEmoji: null,
      statusText: "Working",
      ...resolveModelMeta(activeModel, botRuntime),
      tasks,
    })
  }

  botGroups.sort((a, b) =>
    (b.tasks.length + Number(b.isWorking)) - (a.tasks.length + Number(a.isWorking))
    || Number(b.isWorking) - Number(a.isWorking)
    || a.name.localeCompare(b.name),
  )

  const projectNames = new Map(input.workProjects.map((p) => [p.id, p.name]))
  type ProjectThread = ActiveSessionsSnapshot["workbenchGroups"][number]["threads"][number] & { sortKey: string }
  const byProject = new Map<string, { projectKey: string; ungrouped: boolean; projectName: string; threads: ProjectThread[] }>()

  for (const thread of input.workThreads) {
    if (!isCountableWorkThread(thread)) continue
    total += 1
    const projectName = thread.projectId ? (projectNames.get(thread.projectId) ?? thread.projectName ?? undefined) : undefined
    const projectKey = projectName && thread.projectId ? thread.projectId : "ideas"
    let group = byProject.get(projectKey)
    if (!group) {
      group = { projectKey, ungrouped: !projectName, projectName: projectName ?? "Ideas", threads: [] }
      byProject.set(projectKey, group)
    }
    group.threads.push({
      channelId: thread.channelId,
      title: thread.title.trim() || "New thread",
      ...resolveModelMeta(thread.model, thread.runtime),
      sortKey: thread.lastMessageAt ?? thread.updatedAt,
    })
  }

  const workbenchGroups = [...byProject.values()]
    .sort((a, b) => Number(a.ungrouped) - Number(b.ungrouped) || a.projectName.localeCompare(b.projectName))
    .map(({ projectKey, projectName, threads }) => ({
      projectKey,
      projectName,
      threads: threads
        .sort((a, b) => b.sortKey.localeCompare(a.sortKey) || a.channelId.localeCompare(b.channelId))
        .map(({ channelId, title, modelProvider, modelLabel }) => ({ channelId, title, modelProvider, modelLabel })),
    }))

  return { total, tier: resolveActiveSessionsHeatTier(total), botGroups, workbenchGroups }
}
