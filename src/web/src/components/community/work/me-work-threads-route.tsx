"use client"

import { useCallback, useMemo, useState } from "react"
import { isPresenceOnline, type WorkThreadSummary } from "@alook/shared"
import { FolderPlus } from "lucide-react"
import { Plus, Terminal } from "@/components/icons/lucide"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useCommunityRouter } from "@/contexts/community/module-route"
import { MessageHeader, MessageHeaderMobileBack } from "@/components/community/channels/message-header"
import { Button } from "@/components/ui/button"
import { useMachines } from "@/hooks/community/use-machines"
import { useBreakpoint } from "@/hooks/use-mobile"
import { pickDefaultWorkRuntime, useCreateWorkThread, useWorkThreadRouteSync, useWorkThreads } from "@/hooks/community/use-work-threads"
import { useLocalWorkBridgeSubscription } from "@/hooks/community/use-work-local-win"
import { workThreadHref, workThreadsHref } from "@/lib/community/navigation/community-route"
import { COMMUNITY_COLD_ENTRY_FALLBACK, consumeCommunityColdEntryFailure } from "@/lib/community/navigation/last-community-route"
import { clearLastWorkThreadId, getLastWorkThreadId, setLastWorkThreadId } from "@/lib/community/navigation/last-work-thread"
import { toastApiError } from "@/lib/api/client"
import { useUiHandlers } from "@/stores/community"
import { AddWorkProjectDialog } from "./add-work-project-dialog"
import { WorkThreadView } from "./work-thread-view"

const EMPTY_THREADS: readonly WorkThreadSummary[] = []

export default function MeWorkThreadsRoute({ channelId = null, routeCommitted = true }: {
  channelId?: string | null; routeCommitted?: boolean
}) {
  const router = useCommunityRouter()
  const uiHandlers = useUiHandlers()
  const currentUser = useCurrentUser()
  const breakpoint = useBreakpoint()
  const { data } = useWorkThreads()
  const { machines } = useMachines()
  const createThread = useCreateWorkThread()
  const [addProjectOpen, setAddProjectOpen] = useState(false)
  const defaultMachine = useMemo(() => machines.find((m) => isPresenceOnline(m.status)) ?? machines[0], [machines])
  const threads = data?.threads ?? EMPTY_THREADS
  const activeThreads = useMemo(() => threads.filter((t) => !t.archivedAt), [threads])
  const hasActiveThread = useMemo(
    () => Boolean(channelId && threads.some((t) => t.channelId === channelId)),
    [channelId, threads],
  )

  const defaultDesktopChannelId = !channelId && breakpoint === "desktop"
    ? (() => {
        const remembered = getLastWorkThreadId()
        if (remembered && activeThreads.some((t) => t.channelId === remembered)) {
          return remembered
        }
        return activeThreads[0]?.channelId ?? null
      })()
    : null

  const handleReplaceRoute = useCallback((href: string) => { router.replace(href) }, [router])
  useLocalWorkBridgeSubscription(routeCommitted, currentUser.id)
  useWorkThreadRouteSync({
    userId: currentUser.id,
    channelId,
    hasActiveThread,
    firstChannelId: defaultDesktopChannelId,
    routeCommitted,
    onReplace: handleReplaceRoute,
  })

  const handleMobileBack = useCallback(() => { uiHandlers.goBackMobile(workThreadsHref()) }, [uiHandlers])
  const handleColdEntryMissing = useCallback(() => {
    const wasRemembered = Boolean(channelId && getLastWorkThreadId() === channelId)
    if (channelId) clearLastWorkThreadId(channelId)
    if (channelId && consumeCommunityColdEntryFailure(currentUser.id, workThreadHref(channelId))) {
      router.replace(COMMUNITY_COLD_ENTRY_FALLBACK)
      return
    }
    if (wasRemembered) {
      const fallback = breakpoint === "desktop"
        ? activeThreads.find((t) => t.channelId !== channelId)
        : undefined
      if (fallback) setLastWorkThreadId(fallback.channelId)
      router.replace(fallback ? workThreadHref(fallback.channelId) : workThreadsHref())
    }
  }, [activeThreads, breakpoint, channelId, currentUser.id, router])
  const handleDeleted = useCallback(() => {
    if (channelId) clearLastWorkThreadId(channelId)
    if (channelId && consumeCommunityColdEntryFailure(currentUser.id, workThreadHref(channelId))) {
      router.replace(COMMUNITY_COLD_ENTRY_FALLBACK)
      return
    }
    const fallback = activeThreads.find((t) => t.channelId !== channelId)
    if (fallback) setLastWorkThreadId(fallback.channelId)
    router.replace(fallback ? workThreadHref(fallback.channelId) : workThreadsHref())
  }, [activeThreads, channelId, currentUser.id, router])

  const openThread = useCallback(async (input: { projectId: string | null; machineId: string | null; cwd: string | null; runtime?: string | null }) => {
    const targetMachine = (input.machineId ? machines.find((m) => m.id === input.machineId) : undefined) ?? defaultMachine
    const runtime = input.runtime ?? pickDefaultWorkRuntime(targetMachine)
    try {
      const { thread } = await createThread.mutateAsync({ ...input, runtime })
      router.push(workThreadHref(thread.channelId))
    } catch (err) {
      toastApiError(err, "Failed to create thread")
    }
  }, [createThread, defaultMachine, machines, router])

  if (channelId) {
    return (
      <WorkThreadView
        channelId={channelId}
        routeCommitted={routeCommitted}
        onMobileBack={handleMobileBack}
        onDeleted={handleDeleted}
        onColdEntryMissing={handleColdEntryMissing}
      />
    )
  }

  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <MessageHeader
        leading={<MessageHeaderMobileBack onNavigate={handleMobileBack} label="Back to threads" />}
        identity={
          <div className="flex items-center gap-2">
            <div data-channel-header-icon className="grid size-7 shrink-0 place-items-center rounded-md bg-muted text-foreground"><Terminal className="size-4" /></div>
            <span className="truncate text-sm font-semibold">Threads</span>
          </div>
        }
      />
      <div data-slot="empty-state" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center">
        <div data-slot="empty-state-icon" className="grid size-14 place-items-center rounded-full bg-muted text-foreground"><Terminal className="size-6" /></div>
        <div className="max-w-sm space-y-1">
          <h1 className="text-base font-semibold tracking-tight text-foreground">Run coding sessions directly on your machines</h1>
          <p className="text-xs leading-relaxed text-muted-foreground">Open a project folder or start a scratch thread with native streaming output, tool calls, and zero bot setup.</p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2.5">
          <Button type="button" size="sm" onClick={() => setAddProjectOpen(true)}><FolderPlus className="size-4" /><span>Add project</span></Button>
          <Button type="button" variant="outline" size="sm" disabled={createThread.isPending || !defaultMachine} onClick={() => { void openThread({ projectId: null, machineId: defaultMachine?.id ?? null, cwd: null }) }}>
            <Plus className="size-4" /><span>{defaultMachine ? "New scratch thread" : "Connect a machine first"}</span>
          </Button>
        </div>
      </div>
      {addProjectOpen && (
        <AddWorkProjectDialog open onOpenChange={setAddProjectOpen} machines={machines} currentUserId={currentUser.id} onCreated={(p) => { void openThread({ projectId: p.id, machineId: p.machineId, cwd: p.cwd, runtime: p.defaultRuntime }) }} />
      )}
    </main>
  )
}
