"use client"

import { lazy, Suspense, useCallback, useMemo, useRef, useState } from "react"
import { isPresenceOnline, type WorkProjectSummary, type WorkThreadSummary } from "@alook/shared"
import {
  Archive,
  ChevronRight,
  CircleHelp,
  FolderPlus,
  Pin,
  Plus,
  Search,
  X,
} from "lucide-react"
import { CommunityDndProvider, useCommunityDndScrolling } from "@/components/community/community-dnd"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { useMachines } from "@/hooks/community/use-machines"
import { useLatestRef } from "@/hooks/use-latest-ref"
import {
  useWorkSidebarDndController,
  useWorkSidebarDragState,
  useWorkSidebarDropZone,
  WorkSidebarDndContext,
} from "@/hooks/community/use-work-threads-dnd"
import {
  pickDefaultWorkRuntime,
  useCreateWorkThread,
  useDeleteWorkProject,
  useDeleteWorkThread,
  useUpdateWorkThread,
  useWorkThreads,
} from "@/hooks/community/use-work-threads"
import {
  useWorkProjectCollapseOverrides,
  useWorkSidebarOrderPrefs,
  useWorkThreadUnread,
  useWorkUndoAction,
} from "@/hooks/community/use-work-threads-prefs"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { isWorkThreadActiveStatus } from "@/lib/community/ws/work-events"
import { toastApiError } from "@/lib/api/client"
import { cn } from "@/lib/utils"
import { WorkRunningBars } from "./work-running-bars"
import {
  sortProjectsWithCustomOrder,
  sortThreadsWithCustomOrder,
  WORK_SCRATCH_GROUP_KEY,
  WORK_SIDEBAR_DND_ITEM_TYPE,
  workProjectGroupKey,
  type WorkSidebarDropAction,
  type WorkSidebarDropContext,
} from "@/lib/community/work/work-threads-sidebar-dnd"
import {
  computeVisibleThreads,
  DEFAULT_VISIBLE_THREADS,
  ProjectGroup,
  ThreadRow,
} from "./work-threads-sidebar-rows"

const AddWorkProjectDialog = lazy(() =>
  import("./add-work-project-dialog").then((mod) => ({ default: mod.AddWorkProjectDialog })),
)

const AUTO_EXPAND_PROJECT_COUNT = 4
const FILTER_BAR_PROJECT_THRESHOLD = 4
const FILTER_BAR_THREAD_THRESHOLD = 8
const PINNED_DROP_TARGET = { kind: "pinned-zone" } as const
const SCRATCH_DROP_TARGET = { kind: "scratch-zone" } as const
const ARCHIVED_DROP_TARGET = { kind: "archived-zone" } as const
const EMPTY_PROJECTS: readonly WorkProjectSummary[] = []
const EMPTY_THREADS: readonly WorkThreadSummary[] = []

type WorkThreadsSidebarProps = {
  activeChannelId: string | null
  onSelectThread: (channelId: string) => void
  onDeletedActiveThread?: (nextChannelId: string | null) => void
}

function WorkThreadsSidebarBody({
  activeChannelId,
  onSelectThread,
  onDeletedActiveThread,
}: WorkThreadsSidebarProps) {
  const threadsQuery = useWorkThreads()
  const { machines } = useMachines()
  const createThread = useCreateWorkThread()
  const updateThread = useUpdateWorkThread()
  const deleteThread = useDeleteWorkThread()
  const deleteProject = useDeleteWorkProject()
  const { collapseOverrides, setProjectCollapsed } = useWorkProjectCollapseOverrides()
  const { projectOrder, threadOrderByGroup, setProjectOrder, setThreadGroupOrder } = useWorkSidebarOrderPrefs()
  const { scheduleUndo } = useWorkUndoAction()
  const scrollViewportRef = useRef<HTMLDivElement | null>(null)
  useCommunityDndScrolling(scrollViewportRef, WORK_SIDEBAR_DND_ITEM_TYPE)
  const [expandedCaps, setExpandedCaps] = useState<Record<string, boolean>>({})
  const [scratchExpanded, setScratchExpanded] = useState(false)
  const [archivedToggleOverride, setArchivedToggleOverride] = useState<{
    forActiveChannelId: string | null
    open: boolean
  } | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [runningOnly, setRunningOnly] = useState(false)
  const [addProjectOpen, setAddProjectOpen] = useState(false)

  const machineMap = useMemo(() => new Map(machines.map((m) => [m.id, m])), [machines])
  const defaultMachine = useMemo(() => machines.find((m) => isPresenceOnline(m.status)) ?? machines[0], [machines])
  const projects = threadsQuery.data?.projects ?? EMPTY_PROJECTS
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects])
  const threads = threadsQuery.data?.threads ?? EMPTY_THREADS

  const { unreadChannelIds, markThreadSeen } = useWorkThreadUnread(threads, activeChannelId)

  const activeThreadsAll = useMemo(() => threads.filter((t) => !t.archivedAt), [threads])
  const archivedThreadsAll = useMemo(() => threads.filter((t) => Boolean(t.archivedAt)), [threads])

  const workingCount = useMemo(
    () => activeThreadsAll.filter((t) => isWorkThreadActiveStatus(t.status)).length,
    [activeThreadsAll],
  )
  const waitingTotalCount = useMemo(
    () => activeThreadsAll.filter((t) => t.status === "waiting_input").length,
    [activeThreadsAll],
  )
  const showFilterBar =
    projects.length >= FILTER_BAR_PROJECT_THRESHOLD
    || activeThreadsAll.length >= FILTER_BAR_THREAD_THRESHOLD
    || searchQuery.length > 0
    || runningOnly

  const normalizedQuery = searchQuery.trim().toLowerCase()
  const filtering = normalizedQuery.length > 0 || runningOnly

  const matchesThreadQuery = useCallback(
    (t: WorkThreadSummary) => {
      if (!normalizedQuery) return true
      if ((t.title || "New thread").toLowerCase().includes(normalizedQuery)) return true
      const projectName = t.projectId ? projectMap.get(t.projectId)?.name : undefined
      return Boolean(projectName && projectName.toLowerCase().includes(normalizedQuery))
    },
    [normalizedQuery, projectMap],
  )

  const {
    workingThreads,
    pinnedThreads,
    orderedProjects,
    threadsByProject,
    scratchThreads,
    archivedThreads,
  } = useMemo(() => {
    const working: WorkThreadSummary[] = []
    const pinned: WorkThreadSummary[] = []
    const byProject = new Map<string, WorkThreadSummary[]>()
    const scratch: WorkThreadSummary[] = []

    for (const thread of activeThreadsAll) {
      const isBusy = isWorkThreadActiveStatus(thread.status)
      if (isBusy && matchesThreadQuery(thread)) {
        working.push(thread)
      }
      if (runningOnly && !isBusy) continue
      if (thread.pinnedAt && matchesThreadQuery(thread)) {
        pinned.push(thread)
      }
      if (thread.projectId === null) {
        if (matchesThreadQuery(thread)) {
          scratch.push(thread)
        }
      } else {
        const list = byProject.get(thread.projectId)
        if (list) list.push(thread)
        else byProject.set(thread.projectId, [thread])
      }
    }

    working.sort((a, b) => {
      const aWait = a.status === "waiting_input" ? 1 : 0
      const bWait = b.status === "waiting_input" ? 1 : 0
      if (aWait !== bWait) return bWait - aWait
      return (b.updatedAt).localeCompare(a.updatedAt)
    })
    pinned.sort((a, b) => (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? ""))

    const filteredProjects: WorkProjectSummary[] = []
    for (const project of projects) {
      const allProjectThreads = byProject.get(project.id) ?? EMPTY_THREADS
      if (!filtering) {
        filteredProjects.push(project)
        continue
      }
      const projectNameMatches = normalizedQuery.length > 0 && project.name.toLowerCase().includes(normalizedQuery)
      const matchedThreads = projectNameMatches
        ? [...allProjectThreads]
        : allProjectThreads.filter((t) => !normalizedQuery || (t.title || "New thread").toLowerCase().includes(normalizedQuery))
      if (matchedThreads.length > 0 || (projectNameMatches && !runningOnly)) {
        byProject.set(project.id, matchedThreads)
        filteredProjects.push(project)
      }
    }

    const sortedProjects = sortProjectsWithCustomOrder(filteredProjects, projectOrder)
    for (const [projectId, list] of byProject.entries()) {
      byProject.set(projectId, sortThreadsWithCustomOrder(list, threadOrderByGroup[workProjectGroupKey(projectId)]))
    }
    const orderedScratch = sortThreadsWithCustomOrder(scratch, threadOrderByGroup[WORK_SCRATCH_GROUP_KEY])
    const filteredArchived = archivedThreadsAll.filter((t) => {
      if (runningOnly && !isWorkThreadActiveStatus(t.status)) return false
      return matchesThreadQuery(t)
    })

    return {
      workingThreads: working,
      pinnedThreads: pinned,
      orderedProjects: sortedProjects,
      threadsByProject: byProject,
      scratchThreads: orderedScratch,
      archivedThreads: filteredArchived,
    }
  }, [activeThreadsAll, archivedThreadsAll, filtering, matchesThreadQuery, normalizedQuery, projectOrder, projects, runningOnly, threadOrderByGroup])

  const workingWaitingCount = useMemo(
    () => workingThreads.filter((t) => t.status === "waiting_input").length,
    [workingThreads],
  )

  const autoExpandedProjectIds = useMemo(() => {
    const set = new Set<string>()
    for (let i = 0; i < orderedProjects.length; i += 1) {
      const project = orderedProjects[i]!
      const list = threadsByProject.get(project.id) ?? EMPTY_THREADS
      if (
        i < AUTO_EXPAND_PROJECT_COUNT
        || list.some((t) => t.channelId === activeChannelId || isWorkThreadActiveStatus(t.status))
      ) {
        set.add(project.id)
      }
    }
    return set
  }, [activeChannelId, orderedProjects, threadsByProject])

  const isProjectCollapsed = useCallback((projectId: string) => {
    if (filtering) return false
    if (projectId in collapseOverrides) return Boolean(collapseOverrides[projectId])
    if (orderedProjects.length <= AUTO_EXPAND_PROJECT_COUNT) return false
    return !autoExpandedProjectIds.has(projectId)
  }, [autoExpandedProjectIds, collapseOverrides, filtering, orderedProjects.length])

  const collapseStateRef = useLatestRef({
    autoExpandedProjectIds,
    collapseOverrides,
    orderedProjectsCount: orderedProjects.length,
  })
  const handleToggleCollapse = useCallback((projectId: string) => {
    const {
      autoExpandedProjectIds: autoExpanded,
      collapseOverrides: overrides,
      orderedProjectsCount,
    } = collapseStateRef.current
    const currentlyCollapsed = projectId in overrides
      ? Boolean(overrides[projectId])
      : orderedProjectsCount > AUTO_EXPAND_PROJECT_COUNT && !autoExpanded.has(projectId)
    setProjectCollapsed(projectId, !currentlyCollapsed)
  }, [collapseStateRef, setProjectCollapsed])

  const handleToggleCap = useCallback((projectId: string) => {
    setExpandedCaps((prev) => ({ ...prev, [projectId]: !prev[projectId] }))
  }, [])

  const onSelectThreadRef = useLatestRef(onSelectThread)
  const onDeletedActiveThreadRef = useLatestRef(onDeletedActiveThread)
  const activeChannelIdRef = useLatestRef(activeChannelId)
  const activeThreadsAllRef = useLatestRef(activeThreadsAll)
  const createThreadRef = useLatestRef(createThread)
  const updateThreadRef = useLatestRef(updateThread)
  const deleteThreadRef = useLatestRef(deleteThread)
  const deleteProjectRef = useLatestRef(deleteProject)
  const newThreadTargetRef = useLatestRef({ defaultMachine, machineMap })

  const handleSelectThread = useCallback((channelId: string) => {
    markThreadSeen(channelId)
    onSelectThreadRef.current(channelId)
  }, [markThreadSeen, onSelectThreadRef])

  const handleNewThread = useCallback((project?: WorkProjectSummary) => {
    const { defaultMachine: fallbackMachine, machineMap: currentMachineMap } = newThreadTargetRef.current
    const targetMachine = (project?.machineId ? currentMachineMap.get(project.machineId) : undefined) ?? fallbackMachine
    void createThreadRef.current
      .mutateAsync({
        projectId: project?.id ?? null,
        machineId: project?.machineId ?? targetMachine?.id ?? null,
        cwd: project?.cwd ?? null,
        runtime: project?.defaultRuntime ?? pickDefaultWorkRuntime(targetMachine),
        model: project?.defaultModel ?? null,
        effort: project?.defaultEffort ?? null,
      })
      .then(({ thread }) => {
        if (project) setProjectCollapsed(project.id, false)
        handleSelectThread(thread.channelId)
      })
      .catch((error) => {
        toastApiError(error, "Failed to create thread")
      })
  }, [createThreadRef, handleSelectThread, newThreadTargetRef, setProjectCollapsed])

  const handleDeleteProject = useCallback((projectId: string) => {
    deleteProjectRef.current.mutate(projectId, { onError: (e) => toastApiError(e, "Failed to remove project") })
  }, [deleteProjectRef])

  const handleTogglePinThread = useCallback((thread: WorkThreadSummary) => {
    const nextPinned = !thread.pinnedAt
    updateThreadRef.current.mutate(
      { channelId: thread.channelId, pinned: nextPinned },
      {
        onSuccess: () => {
          if (!nextPinned) {
            scheduleUndo("Thread unpinned", () => {
              void updateThreadRef.current.mutateAsync({ channelId: thread.channelId, pinned: true }).catch((err) => {
                toastApiError(err, "Failed to restore pin")
              })
            })
          }
        },
        onError: (error) => toastApiError(error, nextPinned ? "Failed to pin thread" : "Failed to unpin thread"),
      },
    )
  }, [scheduleUndo, updateThreadRef])

  const handleToggleArchiveThread = useCallback((thread: WorkThreadSummary) => {
    const nextArchived = !thread.archivedAt
    updateThreadRef.current.mutate(
      { channelId: thread.channelId, archived: nextArchived },
      {
        onSuccess: () => {
          if (nextArchived) {
            const isActiveNow = thread.channelId === activeChannelIdRef.current
            if (isActiveNow) {
              const remainingActive = activeThreadsAllRef.current.filter((t) => t.channelId !== thread.channelId)
              onDeletedActiveThreadRef.current?.(remainingActive[0]?.channelId ?? null)
            }
            scheduleUndo("Thread archived", () => {
              void updateThreadRef.current.mutateAsync({ channelId: thread.channelId, archived: false })
                .then(() => {
                  if (isActiveNow) onSelectThreadRef.current(thread.channelId)
                })
                .catch((err) => {
                  toastApiError(err, "Failed to restore thread")
                })
            })
          }
        },
        onError: (error) => toastApiError(error, nextArchived ? "Failed to archive thread" : "Failed to unarchive thread"),
      },
    )
  }, [activeChannelIdRef, activeThreadsAllRef, onDeletedActiveThreadRef, onSelectThreadRef, scheduleUndo, updateThreadRef])

  const visibleScratch = useMemo(
    () => computeVisibleThreads(scratchThreads, activeChannelId, scratchExpanded || filtering),
    [activeChannelId, filtering, scratchExpanded, scratchThreads],
  )

  const threadById = useMemo(() => new Map(threads.map((t) => [t.channelId, t])), [threads])
  const dndContext = useMemo<WorkSidebarDropContext>(() => {
    const threadIdsByGroup: Record<string, string[]> = {
      [WORK_SCRATCH_GROUP_KEY]: scratchThreads.map((t) => t.channelId),
    }
    const visibleThreadIdsByGroup: Record<string, string[]> = {
      [WORK_SCRATCH_GROUP_KEY]: visibleScratch.visible.map((t) => t.channelId),
    }
    for (const [projectId, list] of threadsByProject.entries()) {
      const groupKey = workProjectGroupKey(projectId)
      threadIdsByGroup[groupKey] = list.map((t) => t.channelId)
      visibleThreadIdsByGroup[groupKey] = computeVisibleThreads(
        list,
        activeChannelId,
        Boolean(expandedCaps[projectId]) || filtering,
      ).visible.map((t) => t.channelId)
    }
    return {
      orderedProjectIds: orderedProjects.map((p) => p.id),
      threadIdsByGroup,
      visibleThreadIdsByGroup,
      filtering,
    }
  }, [activeChannelId, expandedCaps, filtering, orderedProjects, scratchThreads, threadsByProject, visibleScratch.visible])

  const handleDndAction = useCallback((action: WorkSidebarDropAction) => {
    if (action.type === "reorder-projects") {
      setProjectOrder(action.projectOrder)
      return
    }
    if (action.type === "reorder-threads") {
      setThreadGroupOrder(action.groupKey, action.threadOrder)
      return
    }
    const targetThread = threadById.get(action.channelId)
    if (!targetThread) return
    if (action.type === "pin-thread") {
      if (!targetThread.pinnedAt && !targetThread.archivedAt) handleTogglePinThread(targetThread)
      return
    }
    if (action.type === "unpin-thread") {
      if (targetThread.pinnedAt) handleTogglePinThread(targetThread)
      return
    }
    if (action.type === "archive-thread") {
      if (!targetThread.archivedAt) handleToggleArchiveThread(targetThread)
    }
  }, [handleToggleArchiveThread, handleTogglePinThread, setProjectOrder, setThreadGroupOrder, threadById])

  const dndController = useWorkSidebarDndController({
    context: dndContext,
    onAction: handleDndAction,
  })

  const handleDeleteThread = useCallback((channelId: string) => {
    deleteThreadRef.current.mutate(channelId, {
      onSuccess: () => {
        if (channelId === activeChannelIdRef.current) {
          const remaining = activeThreadsAllRef.current.filter((t) => t.channelId !== channelId)
          onDeletedActiveThreadRef.current?.(remaining[0]?.channelId ?? null)
        }
      },
      onError: (error) => toastApiError(error, "Failed to delete thread"),
    })
  }, [activeChannelIdRef, activeThreadsAllRef, deleteThreadRef, onDeletedActiveThreadRef])

  const activeThreadIsArchived = useMemo(
    () => Boolean(activeChannelId && archivedThreadsAll.some((t) => t.channelId === activeChannelId)),
    [activeChannelId, archivedThreadsAll],
  )
  const manualArchivedOpen =
    archivedToggleOverride && archivedToggleOverride.forActiveChannelId === activeChannelId
      ? archivedToggleOverride.open
      : activeThreadIsArchived
  const showArchivedOpen = (filtering && archivedThreads.length > 0) || manualArchivedOpen
  const showArchivedOpenRef = useLatestRef(showArchivedOpen)
  const handleOpenAddProject = useCallback(() => setAddProjectOpen(true), [])
  const handleToggleArchivedOpen = useCallback(() => {
    setArchivedToggleOverride({
      forActiveChannelId: activeChannelIdRef.current,
      open: !showArchivedOpenRef.current,
    })
  }, [activeChannelIdRef, showArchivedOpenRef])

  const isError = threadsQuery.isError
  const isPending = threadsQuery.isPending && !threadsQuery.data
  const multiMachine = machines.length > 1
  const emptyFiltered =
    filtering
    && orderedProjects.length === 0
    && scratchThreads.length === 0
    && archivedThreads.length === 0

  const resolveContextLabel = useCallback((thread: WorkThreadSummary) => {
    const scope = thread.projectId
      ? (projectMap.get(thread.projectId)?.name ?? "Project")
      : "Scratch"
    return `${scope} · ${runtimeLabel(thread.runtime)}`
  }, [projectMap])

  return (
    <aside data-testid="work-threads-sidebar" className="flex min-h-0 min-w-0 flex-1 flex-col">
      {showFilterBar && !isPending && !isError && (
        <div className="flex shrink-0 items-center gap-1.5 px-2 pt-2 pb-1">
          <div className="relative flex min-w-0 flex-1 items-center">
            <Search className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground/70" aria-hidden="true" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter threads…"
              aria-label="Filter threads"
              data-testid="work-threads-filter-input"
              className="h-7 w-full rounded-md border border-border/70 bg-background/60 pr-6 pl-7 text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
            />
            {searchQuery.length > 0 && (
              <IconButton
                type="button"
                variant="ghost"
                size="icon-xs"
                tooltip="Clear filter"
                onClick={() => setSearchQuery("")}
                className="absolute right-1 size-5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3" />
              </IconButton>
            )}
          </div>
          {workingCount > 0 && (
            <button
              type="button"
              aria-pressed={runningOnly}
              data-testid="work-threads-running-filter"
              onClick={() => setRunningOnly((prev) => !prev)}
              className={cn(
                "inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2 font-mono text-xs tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                runningOnly
                  ? "border-(--status-online)/50 bg-(--status-online)/15 text-(--status-online)"
                  : "border-border/70 bg-background/50 text-muted-foreground hover:text-foreground",
              )}
              title="Show active threads only"
            >
              {waitingTotalCount > 0 ? (
                <CircleHelp className="size-3 text-warning" aria-hidden="true" />
              ) : (
                <WorkRunningBars size="sm" />
              )}
              <span>{workingCount}</span>
            </button>
          )}
        </div>
      )}

      <ScrollAreaRoot className="flex min-h-0 flex-1 flex-col">
        <ScrollAreaViewport
          ref={scrollViewportRef}
          className="flex min-h-0 flex-1 flex-col overflow-x-clip overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4 px-2 pt-1.5 pb-4"
        >
          <ScrollAreaContent className="flex flex-col gap-3">
            {isError ? (
              <div className="flex flex-col items-center gap-2 px-3 py-6 text-center text-xs text-muted-foreground">
                <p>Couldn&apos;t load threads.</p>
                <button type="button" onClick={() => { void threadsQuery.refetch() }} className="font-medium text-primary hover:underline">Retry</button>
              </div>
            ) : isPending ? (
              <div className="flex flex-col gap-2 px-2 pt-1">
                <Skeleton className="h-5 w-20 rounded" /><Skeleton className="h-7.5 w-full rounded-md" /><Skeleton className="h-7.5 w-full rounded-md" />
              </div>
            ) : emptyFiltered ? (
              <div className="flex flex-col items-center gap-1.5 px-3 py-8 text-center text-xs text-muted-foreground">
                <p>No matching threads</p>
                <button
                  type="button"
                  onClick={() => { setSearchQuery(""); setRunningOnly(false) }}
                  className="font-medium text-primary hover:underline"
                >
                  Reset filter
                </button>
              </div>
            ) : (
              <WorkSidebarDndContext.Provider value={dndController}>
                <WorkThreadsSidebarSections
                  workingThreads={workingThreads}
                  workingWaitingCount={workingWaitingCount}
                  pinnedThreads={pinnedThreads}
                  orderedProjects={orderedProjects}
                  threadsByProject={threadsByProject}
                  scratchThreads={scratchThreads}
                  visibleScratch={visibleScratch}
                  archivedThreads={archivedThreads}
                  projectsCount={projects.length}
                  activeChannelId={activeChannelId}
                  unreadChannelIds={unreadChannelIds}
                  machineMap={machineMap}
                  defaultMachine={defaultMachine}
                  multiMachine={multiMachine}
                  filtering={filtering}
                  createDisabled={createThread.isPending}
                  scratchExpanded={scratchExpanded}
                  showArchivedOpen={showArchivedOpen}
                  expandedCaps={expandedCaps}
                  isProjectCollapsed={isProjectCollapsed}
                  resolveContextLabel={resolveContextLabel}
                  onOpenAddProject={handleOpenAddProject}
                  onToggleCollapse={handleToggleCollapse}
                  onToggleCap={handleToggleCap}
                  onToggleScratchExpanded={setScratchExpanded}
                  onToggleArchivedOpen={handleToggleArchivedOpen}
                  onNewThread={handleNewThread}
                  onDeleteProject={handleDeleteProject}
                  onSelectThread={handleSelectThread}
                  onTogglePinThread={handleTogglePinThread}
                  onToggleArchiveThread={handleToggleArchiveThread}
                  onDeleteThread={handleDeleteThread}
                />
              </WorkSidebarDndContext.Provider>
            )}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar orientation="vertical" />
      </ScrollAreaRoot>

      {addProjectOpen && (
        <Suspense fallback={null}>
          <AddWorkProjectDialog open onOpenChange={setAddProjectOpen} machines={machines} onCreated={handleNewThread} />
        </Suspense>
      )}
    </aside>
  )
}

function WorkThreadsSidebarSections({
  workingThreads,
  workingWaitingCount,
  pinnedThreads,
  orderedProjects,
  threadsByProject,
  scratchThreads,
  visibleScratch,
  archivedThreads,
  projectsCount,
  activeChannelId,
  unreadChannelIds,
  machineMap,
  defaultMachine,
  multiMachine,
  filtering,
  createDisabled,
  scratchExpanded,
  showArchivedOpen,
  expandedCaps,
  isProjectCollapsed,
  resolveContextLabel,
  onOpenAddProject,
  onToggleCollapse,
  onToggleCap,
  onToggleScratchExpanded,
  onToggleArchivedOpen,
  onNewThread,
  onDeleteProject,
  onSelectThread,
  onTogglePinThread,
  onToggleArchiveThread,
  onDeleteThread,
}: {
  workingThreads: readonly WorkThreadSummary[]
  workingWaitingCount: number
  pinnedThreads: readonly WorkThreadSummary[]
  orderedProjects: readonly WorkProjectSummary[]
  threadsByProject: ReadonlyMap<string, WorkThreadSummary[]>
  scratchThreads: readonly WorkThreadSummary[]
  visibleScratch: { visible: WorkThreadSummary[]; hiddenCount: number }
  archivedThreads: readonly WorkThreadSummary[]
  projectsCount: number
  activeChannelId: string | null
  unreadChannelIds: ReadonlySet<string>
  machineMap: ReadonlyMap<string, ReturnType<typeof useMachines>["machines"][number]>
  defaultMachine: ReturnType<typeof useMachines>["machines"][number] | undefined
  multiMachine: boolean
  filtering: boolean
  createDisabled: boolean
  scratchExpanded: boolean
  showArchivedOpen: boolean
  expandedCaps: Readonly<Record<string, boolean>>
  isProjectCollapsed: (projectId: string) => boolean
  resolveContextLabel: (thread: WorkThreadSummary) => string
  onOpenAddProject: () => void
  onToggleCollapse: (projectId: string) => void
  onToggleCap: (projectId: string) => void
  onToggleScratchExpanded: (expanded: boolean) => void
  onToggleArchivedOpen: () => void
  onNewThread: (project?: WorkProjectSummary) => void
  onDeleteProject: (projectId: string) => void
  onSelectThread: (channelId: string) => void
  onTogglePinThread: (thread: WorkThreadSummary) => void
  onToggleArchiveThread: (thread: WorkThreadSummary) => void
  onDeleteThread: (channelId: string) => void
}) {
  const { activeItem } = useWorkSidebarDragState()
  const { connectDropZone: connectPinnedDrop, isOver: isPinnedOver } = useWorkSidebarDropZone({ target: PINNED_DROP_TARGET })
  const { connectDropZone: connectScratchDrop, isOver: isScratchOver } = useWorkSidebarDropZone({ target: SCRATCH_DROP_TARGET })
  const { connectDropZone: connectArchivedDrop, isOver: isArchivedOver } = useWorkSidebarDropZone({ target: ARCHIVED_DROP_TARGET })

  const isDraggingActiveThread = Boolean(activeItem?.kind === "thread" && !activeItem.archived)
  const isDraggingUnpinnedActiveThread = Boolean(isDraggingActiveThread && activeItem?.kind === "thread" && !activeItem.pinned)

  return (
    <>
      {workingThreads.length > 0 && (
        <div data-testid="work-working-shelf" className="flex flex-col gap-0.5">
          <div data-slot="dm-sidebar-contacts-header" className="flex items-center justify-between px-2 pt-0.5 pb-1 text-xs font-semibold text-muted-foreground/80 select-none">
            <span>Working</span>
            <span className="inline-flex items-center gap-1.5 font-mono text-xs tabular-nums">
              {workingWaitingCount > 0 && (
                <span
                  data-testid="work-working-shelf-waiting-count"
                  className="inline-flex items-center gap-0.5 text-warning"
                  aria-label={`${workingWaitingCount} waiting for input`}
                >
                  <CircleHelp className="size-3" aria-hidden="true" />
                  <span>{workingWaitingCount}</span>
                </span>
              )}
              <span className="text-muted-foreground/65">{workingThreads.length}</span>
            </span>
          </div>
          {workingThreads.map((t) => (
            <ThreadRow
              key={`working-${t.channelId}`}
              thread={t}
              active={t.channelId === activeChannelId}
              contextLabel={resolveContextLabel(t)}
              variant="working"
              onSelect={onSelectThread}
              onTogglePin={onTogglePinThread}
              onToggleArchive={onToggleArchiveThread}
              onDelete={onDeleteThread}
            />
          ))}
        </div>
      )}

      {(pinnedThreads.length > 0 || isDraggingUnpinnedActiveThread) && (
        <div
          ref={connectPinnedDrop}
          data-testid={pinnedThreads.length > 0 ? "work-pinned-section" : "work-pinned-drop-zone"}
          data-drop-zone="pinned"
          data-drop-over={isPinnedOver ? "true" : undefined}
          className={cn(
            "flex flex-col gap-0.5 rounded-md transition-colors",
            isPinnedOver && "bg-primary/5 ring-1 ring-primary/50",
          )}
        >
          {pinnedThreads.length > 0 ? (
            <>
              <div data-slot="dm-sidebar-contacts-header" className="flex items-center justify-between px-2 pt-0.5 pb-1 text-xs font-semibold text-muted-foreground/80 select-none">
                <span>Pinned</span>
                <span className="font-mono text-xs tabular-nums text-muted-foreground/65">{pinnedThreads.length}</span>
              </div>
              {pinnedThreads.map((t) => (
                <ThreadRow
                  key={`pinned-${t.channelId}`}
                  thread={t}
                  active={t.channelId === activeChannelId}
                  unread={unreadChannelIds.has(t.channelId)}
                  contextLabel={resolveContextLabel(t)}
                  variant="pinned"
                  onSelect={onSelectThread}
                  onTogglePin={onTogglePinThread}
                  onToggleArchive={onToggleArchiveThread}
                  onDelete={onDeleteThread}
                />
              ))}
            </>
          ) : (
            <div
              className={cn(
                "flex min-h-8 items-center gap-1.5 rounded-md border border-dashed px-2 py-1 text-xs transition-colors",
                isPinnedOver
                  ? "border-primary bg-primary/10 text-foreground"
                  : "border-border/80 bg-muted/20 text-muted-foreground",
              )}
            >
              <Pin className="size-3.5 shrink-0" aria-hidden="true" />
              <span>Drop to pin</span>
            </div>
          )}
        </div>
      )}

      <div className="flex flex-col gap-0.5">
        <div data-slot="dm-sidebar-contacts-header" className="flex items-center justify-between px-2 pt-0.5 pb-1 text-xs font-semibold text-muted-foreground/80 select-none">
          <span>Projects</span>
          <IconButton
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="work-add-project-button"
            tooltip="Add project folder"
            className="-mr-1 size-6 rounded-md text-muted-foreground hover:text-foreground"
            onClick={onOpenAddProject}
          >
            <FolderPlus className="size-3.5" />
          </IconButton>
        </div>
        {orderedProjects.length === 0 && !filtering ? (
          <button
            type="button"
            onClick={onOpenAddProject}
            className="flex min-h-8 items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent/50 hover:text-foreground"
          >
            <FolderPlus className="size-3.5 shrink-0 opacity-75" /><span>Add a repo folder…</span>
          </button>
        ) : orderedProjects.map((project) => {
          const projectThreads = threadsByProject.get(project.id) ?? EMPTY_THREADS
          const projectActiveChannelId = activeChannelId && projectThreads.some((t) => t.channelId === activeChannelId)
            ? activeChannelId
            : null
          return (
            <ProjectGroup
              key={project.id}
              project={project}
              threads={projectThreads}
              activeChannelId={projectActiveChannelId}
              unreadChannelIds={unreadChannelIds}
              machine={project.machineId ? machineMap.get(project.machineId) : undefined}
              multiMachine={multiMachine}
              collapsed={isProjectCollapsed(project.id)}
              expandedCap={Boolean(expandedCaps[project.id])}
              filtering={filtering}
              createDisabled={createDisabled}
              onToggleCollapse={onToggleCollapse}
              onToggleCap={onToggleCap}
              onNewThread={onNewThread}
              onDeleteProject={onDeleteProject}
              onSelectThread={onSelectThread}
              onTogglePinThread={onTogglePinThread}
              onToggleArchiveThread={onToggleArchiveThread}
              onDeleteThread={onDeleteThread}
            />
          )
        })}
      </div>

      {(!filtering || scratchThreads.length > 0) && (
        <div
          ref={connectScratchDrop}
          data-testid="work-scratch-section"
          data-drop-zone="scratch"
          data-drop-over={isScratchOver ? "true" : undefined}
          className={cn(
            "flex flex-col gap-0.5 rounded-md transition-colors",
            isScratchOver && "bg-primary/5 ring-1 ring-primary/50",
          )}
        >
          <div data-slot="dm-sidebar-contacts-header" className="flex items-center justify-between px-2 pt-0.5 pb-1 text-xs font-semibold text-muted-foreground/80 select-none">
            <span>Scratch</span>
            <IconButton
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="work-new-scratch-button"
              tooltip={defaultMachine ? "New scratch thread" : "Connect a machine first"}
              tooltipWhenDisabled
              disabled={createDisabled || !defaultMachine}
              className="-mr-1 size-6 rounded-md text-muted-foreground hover:text-foreground"
              onClick={() => onNewThread()}
            >
              <Plus className="size-3.5" />
            </IconButton>
          </div>
          {scratchThreads.length === 0 && projectsCount === 0 ? (
            <button
              type="button"
              disabled={createDisabled || !defaultMachine}
              onClick={() => onNewThread()}
              className="flex min-h-8 items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent/50 hover:text-foreground disabled:opacity-50"
            >
              <Plus className="size-3.5 shrink-0 opacity-75" /><span>{defaultMachine ? "Start a quick thread…" : "Connect a machine first…"}</span>
            </button>
          ) : (
            <>
              {visibleScratch.visible.map((t) => (
                <ThreadRow
                  key={t.channelId}
                  thread={t}
                  active={t.channelId === activeChannelId}
                  unread={unreadChannelIds.has(t.channelId)}
                  machine={t.machineId ? machineMap.get(t.machineId) : undefined}
                  showMachine={multiMachine}
                  onSelect={onSelectThread}
                  onTogglePin={onTogglePinThread}
                  onToggleArchive={onToggleArchiveThread}
                  onDelete={onDeleteThread}
                />
              ))}
              {visibleScratch.hiddenCount > 0 && (
                <button
                  type="button"
                  onClick={() => onToggleScratchExpanded(true)}
                  className="flex h-7 items-center rounded-md px-2 text-left text-xs font-medium text-muted-foreground/80 transition-colors hover:bg-sidebar-accent/40 hover:text-foreground"
                >
                  Show {visibleScratch.hiddenCount} more
                </button>
              )}
              {scratchExpanded && !filtering && scratchThreads.length > DEFAULT_VISIBLE_THREADS && (
                <button
                  type="button"
                  onClick={() => onToggleScratchExpanded(false)}
                  className="flex h-7 items-center rounded-md px-2 text-left text-xs font-medium text-muted-foreground/75 transition-colors hover:bg-sidebar-accent/40 hover:text-foreground"
                >
                  Show less
                </button>
              )}
            </>
          )}
        </div>
      )}

      {(archivedThreads.length > 0 || isDraggingActiveThread) && (
        <div
          ref={connectArchivedDrop}
          data-testid={archivedThreads.length > 0 ? "work-archived-section" : "work-archived-drop-zone"}
          data-drop-zone="archived"
          data-drop-over={isArchivedOver ? "true" : undefined}
          className={cn(
            "flex flex-col gap-0.5 rounded-md transition-colors",
            isArchivedOver && "bg-primary/5 ring-1 ring-primary/50",
          )}
        >
          {archivedThreads.length > 0 ? (
            <>
              <button
                type="button"
                aria-expanded={showArchivedOpen}
                data-testid="work-archived-toggle"
                onClick={onToggleArchivedOpen}
                className="flex min-h-8 w-full items-center justify-between rounded-md px-2 py-1 text-left text-xs font-semibold text-muted-foreground/80 transition-colors hover:bg-sidebar-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-7"
              >
                <span className="inline-flex items-center gap-1.5">
                  <ChevronRight
                    className={cn(
                      "size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-150",
                      showArchivedOpen && "rotate-90",
                    )}
                  />
                  <span>Archived</span>
                </span>
                <span className="font-mono text-xs tabular-nums text-muted-foreground/65">{archivedThreads.length}</span>
              </button>
              {showArchivedOpen && (
                <div className="flex flex-col gap-0.5">
                  {archivedThreads.map((t) => (
                    <ThreadRow
                      key={t.channelId}
                      thread={t}
                      active={t.channelId === activeChannelId}
                      contextLabel={resolveContextLabel(t)}
                      onSelect={onSelectThread}
                      onTogglePin={onTogglePinThread}
                      onToggleArchive={onToggleArchiveThread}
                      onDelete={onDeleteThread}
                    />
                  ))}
                </div>
              )}
            </>
          ) : (
            <div
              className={cn(
                "flex min-h-8 items-center gap-1.5 rounded-md border border-dashed px-2 py-1 text-xs transition-colors",
                isArchivedOver
                  ? "border-primary bg-primary/10 text-foreground"
                  : "border-border/80 bg-muted/20 text-muted-foreground",
              )}
            >
              <Archive className="size-3.5 shrink-0" aria-hidden="true" />
              <span>Drop to archive</span>
            </div>
          )}
        </div>
      )}
    </>
  )
}

export function WorkThreadsSidebar(props: WorkThreadsSidebarProps) {
  return (
    <CommunityDndProvider>
      <WorkThreadsSidebarBody {...props} />
    </CommunityDndProvider>
  )
}
