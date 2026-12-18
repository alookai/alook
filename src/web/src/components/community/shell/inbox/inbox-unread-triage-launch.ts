import type { QueryClient } from "@tanstack/react-query"
import { formatHandle, requiresExplicitModel, type WorkThreadSummary } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { getCommunityDbRegistry } from "@/lib/community-db/collections"
import { botsOptions, type BotsResourceResponse } from "@/lib/community/bots/bots"
import { normalizeRuntimes, type MachineSummary } from "@/lib/community/bots/machines"
import { acceptMessageIntent } from "@/lib/community/messages/message-send-intent"
import { workThreadHref } from "@/lib/community/navigation/community-route"
import { setLastWorkThreadId } from "@/lib/community/navigation/last-work-thread"
import { patchWorkThreadCacheSafe, type WorkThreadsListData } from "@/lib/community/ws/work-events"
import { communityKeys } from "@/lib/query-keys"
import { sendWorkTurnLocalFirst } from "@/hooks/community/use-work-local-win"
import { captureWorkbenchFirstHumanMessage, pickDefaultWorkRuntime } from "@/hooks/community/use-work-threads"
import { enqueueWorkThreadPromptRestore } from "@/stores/community/work-prompt-restore"
import { startOptimisticWorkLiveTurn } from "@/stores/community/work-stream"
import { rollbackWorkChannelOptimisticSend, settleWorkOptimisticLiveTurn } from "../../work/use-work-thread-send"
import {
  extractAvailableWorkRuntimeIds,
  pickRecentWorkThreadOptions,
  rememberWorkRuntimeDefaults,
  resolveWorkDraftOptions,
} from "../../work/work-draft-store"
import { buildInboxTriagePrompt, INBOX_TRIAGE_THREAD_TITLE, type InboxTriagePromptContext } from "./inbox-unread-triage"
import type { UnreadRowEntry } from "./inbox-unread-deck-entries"

export function resolveInboxTriageWorkOptions({
  machine,
  bots,
  recentThreads,
}: {
  machine: MachineSummary
  bots?: ReadonlyArray<{ runtime?: string | null; isActive?: boolean }> | null
  recentThreads?: ReadonlyArray<{ projectId: string | null; runtime: string; model: string | null; effort: string | null; archivedAt?: string | null }>
}): { runtime: string; model: string | null; effort: string | null } {
  const availableRuntimes = extractAvailableWorkRuntimeIds(machine)
  const resolved = resolveWorkDraftOptions({
    projectId: null,
    draftRuntime: null,
    draftModel: null,
    draftEffort: null,
    recentFallback: pickRecentWorkThreadOptions(recentThreads, null, availableRuntimes),
    fallbackRuntime: pickDefaultWorkRuntime(machine, bots),
    availableRuntimes,
  })
  if (requiresExplicitModel(resolved.runtime) && !resolved.model) {
    const matched = normalizeRuntimes(machine, resolved.runtime).find((rt) => rt.id === resolved.runtime)
    return { ...resolved, model: matched?.reasoning?.defaultModelId ?? matched?.reasoning?.models?.[0]?.id ?? null }
  }
  return resolved
}

export async function launchInboxTriageWorkThread({
  queryClient,
  viewerId,
  machine,
  unreadEntries,
  dmsByChannelId,
  onNavigateToThread,
  isStale,
}: {
  queryClient: QueryClient
  viewerId: string
  machine: MachineSummary
  unreadEntries: readonly UnreadRowEntry[]
  dmsByChannelId?: InboxTriagePromptContext["dms"]
  onNavigateToThread: (channelId: string, href: string) => void
  isStale?: () => boolean
}): Promise<{ channelId: string } | null> {
  const cachedBots = queryClient.getQueryData<BotsResourceResponse>(communityKeys.bots())?.bots
  const bots = cachedBots ?? (await queryClient.query(botsOptions()).catch(() => undefined))?.bots
  if (isStale?.()) return null

  const recentThreads = queryClient.getQueryData<WorkThreadsListData>(communityKeys.workThreads())?.threads
  const { runtime, model, effort } = resolveInboxTriageWorkOptions({ machine, bots, recentThreads })

  const registry = getCommunityDbRegistry(queryClient)
  const prompt = buildInboxTriagePrompt(unreadEntries, {
    servers: registry?.collections.servers,
    channels: registry?.collections.channels,
    profiles: registry?.collections.profiles,
    readStates: registry?.collections.readStates,
    dms: dmsByChannelId,
  })

  const { thread } = await apiFetch<{ thread: WorkThreadSummary }>("/api/work/threads", {
    method: "POST",
    body: JSON.stringify({ projectId: null, machineId: machine.id, cwd: null, title: INBOX_TRIAGE_THREAD_TITLE, runtime, model, effort }),
  })
  if (isStale?.()) return null

  patchWorkThreadCacheSafe(queryClient, thread, { source: "server" })
  rememberWorkRuntimeDefaults(null, { runtime, model, effort })

  const targetChannelId = thread.channelId
  const viewerProfile = registry?.collections.profiles.get(viewerId)
  const clientNonce = crypto.randomUUID()
  const optimisticTurnId = `opt-${clientNonce}`

  if (registry?.runtime) {
    acceptMessageIntent(registry.runtime, { kind: "dm", id: targetChannelId }, {
      content: prompt,
      author: { id: viewerId, name: viewerProfile?.name ?? "You", avatar: viewerProfile?.avatar ?? "" },
      nonce: clientNonce,
    })
  }
  startOptimisticWorkLiveTurn(targetChannelId, optimisticTurnId, { sessionPhase: "reading", optimisticPending: true })
  setLastWorkThreadId(targetChannelId)
  onNavigateToThread(targetChannelId, workThreadHref(targetChannelId))

  try {
    const ownerHandle = viewerProfile?.name && viewerProfile?.discriminator
      ? formatHandle(viewerProfile.name, viewerProfile.discriminator)
      : undefined
    const res = await sendWorkTurnLocalFirst(
      queryClient,
      { channelId: targetChannelId, content: prompt, clientNonce, runtime, model, effort, ...(ownerHandle ? { ownerHandle } : {}) },
      viewerId,
    )
    if (isStale?.()) return null
    if (res.thread && !res.localDispatched) patchWorkThreadCacheSafe(queryClient, res.thread, { source: "server" })
    settleWorkOptimisticLiveTurn(targetChannelId, optimisticTurnId, res)
    captureWorkbenchFirstHumanMessage(queryClient, viewerId)
  } catch (err) {
    rollbackWorkChannelOptimisticSend(registry, targetChannelId, clientNonce, optimisticTurnId)
    if (isStale?.()) return null
    enqueueWorkThreadPromptRestore(targetChannelId, { text: prompt })
    throw err
  }

  return { channelId: targetChannelId }
}
