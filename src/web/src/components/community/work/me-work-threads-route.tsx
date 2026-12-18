"use client"

import { useCallback, useMemo, useState } from "react"
import { isPresenceOnline, type WorkThreadSummary } from "@alook/shared"
import { FolderPlus } from "lucide-react"
import { Plus, Pointer } from "@/components/icons/lucide"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"
import { useCommunityRouter } from "@/contexts/community/module-route"
import { MessageHeader, MessageHeaderMobileBack } from "@/components/community/channels/message-header"
import { Button } from "@/components/ui/button"
import { useMachines } from "@/hooks/community/use-machines"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useWorkThreadRouteSync, useWorkThreads } from "@/hooks/community/use-work-threads"
import { useLocalWorkBridgeSubscription } from "@/hooks/community/use-work-local-win"
import { workThreadHref, workThreadsHref } from "@/lib/community/navigation/community-route"
import { COMMUNITY_COLD_ENTRY_FALLBACK, consumeCommunityColdEntryFailure } from "@/lib/community/navigation/last-community-route"
import { clearLastWorkThreadId, getLastWorkThreadId, setLastWorkThreadId } from "@/lib/community/navigation/last-work-thread"
import { useUiHandlers } from "@/stores/community"
import { AddWorkProjectDialog } from "./add-work-project-dialog"
import { extractAvailableWorkRuntimeIds, openWorkDraft, pickRecentWorkThreadOptions, WORK_DRAFT_CHANNEL_ID } from "./work-draft-store"
import { WorkDraftThreadView } from "./work-draft-thread-view"
import { WorkThreadView } from "./work-thread-view"

const EMPTY_THREADS: readonly WorkThreadSummary[] = []

export default function MeWorkThreadsRoute({ channelId = null, routeCommitted = true }: {
  channelId?: string | null; routeCommitted?: boolean
}) {
  const router = useCommunityRouter()
  const desktopTabs = useOptionalDesktopTabActions()
  const uiHandlers = useUiHandlers()
  const currentUser = useCurrentUser()
  const breakpoint = useBreakpoint()
  const { data } = useWorkThreads()
  const { machines } = useMachines()
  const [addProjectOpen, setAddProjectOpen] = useState(false)
  const defaultMachine = useMemo(() => machines.find((m) => isPresenceOnline(m.status)) ?? machines[0], [machines])
  const threads = data?.threads ?? EMPTY_THREADS
  const activeThreads = useMemo(() => threads.filter((t) => !t.archivedAt), [threads])
  const isDraft = channelId === WORK_DRAFT_CHANNEL_ID
  const hasActiveThread = useMemo(
    () => Boolean(channelId && !isDraft && threads.some((t) => t.channelId === channelId)),
    [channelId, isDraft, threads],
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

  const openDraftThread = useCallback((input: {
    projectId: string | null
    machineId: string | null
    cwd: string | null
    gitBranch?: string | null
    runtime?: string | null
    model?: string | null
    effort?: string | null
  }) => {
    const targetMachine = (input.machineId ? machines.find((m) => m.id === input.machineId) : undefined) ?? defaultMachine
    const availableRuntimes = extractAvailableWorkRuntimeIds(targetMachine)
    const runtime = input.runtime ?? null
    const hasExplicitDefaults = Boolean(input.runtime || input.model || input.effort)
    openWorkDraft({
      projectId: input.projectId,
      machineId: input.machineId ?? targetMachine?.id ?? null,
      cwd: input.cwd,
      gitBranch: input.gitBranch ?? null,
      runtime,
      model: input.model ?? null,
      effort: input.effort ?? null,
      hasExplicitDefaults,
      availableRuntimes,
      recentFallback: hasExplicitDefaults
        ? null
        : pickRecentWorkThreadOptions(activeThreads, input.projectId, availableRuntimes),
    })
    router.push(workThreadHref(WORK_DRAFT_CHANNEL_ID))
  }, [activeThreads, defaultMachine, machines, router])

  const handleDraftCreated = useCallback((newChannelId: string) => {
    setLastWorkThreadId(newChannelId)
    desktopTabs?.promoteWorkDraftTab(newChannelId)
    router.replace(workThreadHref(newChannelId))
  }, [desktopTabs, router])

  if (isDraft) {
    return (
      <WorkDraftThreadView
        routeCommitted={routeCommitted}
        onMobileBack={handleMobileBack}
        onCreatedThread={handleDraftCreated}
      />
    )
  }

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
            <div data-channel-header-icon className="grid size-7 shrink-0 place-items-center rounded-md bg-muted text-foreground"><Pointer className="size-4" /></div>
            <span className="truncate text-sm font-semibold">Workbench</span>
          </div>
        }
      />
      <div data-slot="empty-state" className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center">
        <div data-slot="empty-state-icon" className="grid size-14 place-items-center rounded-full bg-muted text-foreground"><Pointer className="size-6" /></div>
        <div className="max-w-sm space-y-1">
          <h1 className="text-base font-semibold tracking-tight text-foreground">Run coding sessions on your machines</h1>
          <p className="text-xs leading-relaxed text-muted-foreground">Open a folder or start an idea with live output and tools.</p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2.5">
          <Button type="button" size="sm" onClick={() => setAddProjectOpen(true)}><FolderPlus className="size-4" /><span>Add folder</span></Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid={defaultMachine ? "work-empty-new-idea" : "work-empty-connect-machine"}
            onClick={() => {
              if (defaultMachine) {
                openDraftThread({ projectId: null, machineId: defaultMachine.id, cwd: null })
              } else {
                router.push("/c/me/machines")
              }
            }}
          >
            <Plus className="size-4" /><span>{defaultMachine ? "New idea" : "Connect a machine first"}</span>
          </Button>
        </div>
      </div>
      {addProjectOpen && (
        <AddWorkProjectDialog
          open
          onOpenChange={setAddProjectOpen}
          machines={machines}
          currentUserId={currentUser.id}
          onCreated={(p) => {
            openDraftThread({
              projectId: p.id,
              machineId: p.machineId,
              cwd: p.cwd,
              gitBranch: p.gitBranch,
              runtime: p.defaultRuntime,
              model: p.defaultModel,
              effort: p.defaultEffort,
            })
          }}
        />
      )}
    </main>
  )
}
