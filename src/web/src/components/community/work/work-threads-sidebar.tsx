"use client"

import { useCallback, useMemo, useRef, useState, type ReactNode } from "react"
import { isPresenceOnline, type WorkProjectSummary, type WorkThreadSummary } from "@alook/shared"
import { CircleHelp, HelpCircle, Plus, Search, X } from "@/components/icons/lucide"
import { CommunityDndProvider, useCommunityDndScrolling } from "@/components/community/community-dnd"
import { IconButton } from "@/components/ui/icon-button"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { overlayLoad } from "@/lib/overlay-load"
import { ScrollArea, ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { useMachines, type MachineSummary } from "@/hooks/community/use-machines"
import { useLatestRef } from "@/hooks/use-latest-ref"
import {
  useWorkSidebarDndController,
  WorkSidebarDndContext,
} from "@/hooks/community/use-work-threads-dnd"
import {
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
import { compactRuntimeLabel } from "@/lib/community/bots/runtime-label"
import { tid } from "@/lib/community/testids"
import { isWorkThreadActiveStatus } from "@/lib/community/ws/work-events"
import { useWorkThreadAttentionScopes } from "@/lib/community-db/work-thread-attention"
import { toastApiError } from "@/lib/api/client"
import { cn } from "@/lib/utils"
import { WorkRunningBars } from "./work-running-bars"
import {
  computeVisibleThreads,
  sortProjectsWithCustomOrder,
  sortThreadsWithCustomOrder,
  WORK_SCRATCH_GROUP_KEY,
  WORK_SIDEBAR_DND_ITEM_TYPE,
  workProjectGroupKey,
  type WorkSidebarDropAction,
  type WorkSidebarDropContext,
} from "@/lib/community/work/work-threads-sidebar-dnd"
import { AddWorkProjectDialog } from "./add-work-project-dialog"
import {
  openWorkDraftForTarget,
  useWorkDraftProjectId,
  WORK_DRAFT_CHANNEL_ID,
} from "./work-draft-store"
import { ArchivedSectionHeaderRow, ThreadRow } from "./work-threads-sidebar-rows"
import { WorkThreadsSidebarVirtualList } from "./work-threads-sidebar-virtual-list"

const AUTO_EXPAND_PROJECT_COUNT = 4
const FILTER_BAR_PROJECT_THRESHOLD = 4
const FILTER_BAR_THREAD_THRESHOLD = 8
const EMPTY_PROJECTS: readonly WorkProjectSummary[] = []
const EMPTY_THREADS: readonly WorkThreadSummary[] = []
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const EMPTY_STRING_ARRAY: readonly string[] = []
const EMPTY_THREAD_ORDER: Readonly<Record<string, readonly string[]>> = {}
const SIDEBAR_TITLE_STYLE = { fontSize: "1.75rem" } as const
const noop = () => {}

const WorkbenchHelpGallery = createPreloadableLazy(
  () => import("@/components/community/onboarding-tiles/workbench-help-gallery").then((m) => m.WorkbenchHelpGallery),
).Component
Object.assign(WorkbenchHelpGallery, { displayName: "WorkbenchHelpGallery" })

function compareThreadsStable(a: WorkThreadSummary, b: WorkThreadSummary): number {
  return (
    b.createdAt.localeCompare(a.createdAt)
    || a.channelId.localeCompare(b.channelId)
  )
}

export type WorkThreadsSidebarViewProps = {
  projects: readonly WorkProjectSummary[]; threads: readonly WorkThreadSummary[]; machines: readonly MachineSummary[]
  activeChannelId: string | null; activeDraftProjectId?: string | null; activeDraftInScratch?: boolean
  unreadChannelIds?: ReadonlySet<string>; collapseOverrides?: Readonly<Record<string, boolean>>
  projectOrder?: readonly string[]; threadOrderByGroup?: Readonly<Record<string, readonly string[]>>
  isPending?: boolean; isError?: boolean; onRetry?: () => void
  onSetProjectCollapsed?: (projectId: string, collapsed: boolean) => void
  onSetProjectOrder?: (order: string[]) => void; onSetThreadGroupOrder?: (groupKey: string, order: string[]) => void
  onSelectThread: (channelId: string) => void; onOpenAddProject?: () => void; onNewThread?: (project?: WorkProjectSummary) => void
  onNewScratchThread?: () => void; onDeleteProject?: (projectId: string) => void; onRenameThread?: (channelId: string, title: string) => void
  onTogglePinThread?: (thread: WorkThreadSummary) => void; onToggleArchiveThread?: (thread: WorkThreadSummary) => void
  onDeleteThread?: (channelId: string) => void; onOpenHelp?: () => void; children?: ReactNode
}

function WorkThreadsSidebarViewBody({
  projects, threads, machines, activeChannelId, activeDraftProjectId = null, activeDraftInScratch = false,
  unreadChannelIds = EMPTY_STRING_SET, collapseOverrides: controlledCollapse, projectOrder = EMPTY_STRING_ARRAY,
  threadOrderByGroup = EMPTY_THREAD_ORDER, isPending = false, isError = false, onRetry = noop,
  onSetProjectCollapsed, onSetProjectOrder: setProjectOrder = noop, onSetThreadGroupOrder: setThreadGroupOrder = noop,
  onSelectThread, onOpenAddProject = noop, onNewThread = noop, onNewScratchThread = noop, onDeleteProject = noop,
  onRenameThread = noop, onTogglePinThread = noop, onToggleArchiveThread = noop, onDeleteThread = noop, onOpenHelp, children,
}: WorkThreadsSidebarViewProps) {
  const [localCollapse, setLocalCollapse] = useState<Record<string, boolean>>({})
  const collapseOverrides = controlledCollapse ?? localCollapse
  const setProjectCollapsed = useCallback((projectId: string, collapsed: boolean) => (
    onSetProjectCollapsed ? onSetProjectCollapsed(projectId, collapsed) : setLocalCollapse((prev) => ({ ...prev, [projectId]: collapsed }))
  ), [onSetProjectCollapsed])
  const scrollViewportRef = useRef<HTMLDivElement | null>(null)
  useCommunityDndScrolling(scrollViewportRef, WORK_SIDEBAR_DND_ITEM_TYPE)
  const [expandedCaps, setExpandedCaps] = useState<Record<string, boolean>>({})
  const [scratchExpanded, setScratchExpanded] = useState(false)
  const [archivedOpen, setArchivedOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [runningOnly, setRunningOnly] = useState(false)

  const machineMap = useMemo(() => new Map(machines.map((m) => [m.id, m])), [machines])
  const defaultMachine = useMemo(() => machines.find((m) => isPresenceOnline(m.status)) ?? machines[0], [machines])
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects])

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
    pinnedThreads,
    orderedProjects,
    threadsByProject,
    scratchThreads,
    archivedThreads,
  } = useMemo(() => {
    const pinned: WorkThreadSummary[] = []
    const byProject = new Map<string, WorkThreadSummary[]>()
    const scratch: WorkThreadSummary[] = []

    for (const thread of activeThreadsAll) {
      const isBusy = isWorkThreadActiveStatus(thread.status)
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
      if (matchedThreads.length > 0 || (projectNameMatches && !runningOnly) || activeDraftProjectId === project.id) {
        byProject.set(project.id, matchedThreads)
        filteredProjects.push(project)
      }
    }

    const sortedProjects = sortProjectsWithCustomOrder(filteredProjects, projectOrder)
    for (const [projectId, list] of byProject.entries()) {
      const stableList = [...list].sort(compareThreadsStable)
      byProject.set(projectId, sortThreadsWithCustomOrder(stableList, threadOrderByGroup[workProjectGroupKey(projectId)]))
    }
    const stableScratch = [...scratch].sort(compareThreadsStable)
    const orderedScratch = sortThreadsWithCustomOrder(stableScratch, threadOrderByGroup[WORK_SCRATCH_GROUP_KEY])
    const filteredArchived = archivedThreadsAll
      .filter((t) => {
        if (runningOnly && !isWorkThreadActiveStatus(t.status)) return false
        return matchesThreadQuery(t)
      })
      .sort(compareThreadsStable)

    return {
      pinnedThreads: pinned,
      orderedProjects: sortedProjects,
      threadsByProject: byProject,
      scratchThreads: orderedScratch,
      archivedThreads: filteredArchived,
    }
  }, [activeDraftProjectId, activeThreadsAll, archivedThreadsAll, filtering, matchesThreadQuery, normalizedQuery, projectOrder, projects, runningOnly, threadOrderByGroup])

  const autoExpandedProjectIds = useMemo(() => {
    const set = new Set<string>()
    for (let i = 0; i < orderedProjects.length; i += 1) {
      const project = orderedProjects[i]!
      const list = threadsByProject.get(project.id) ?? EMPTY_THREADS
      if (
        i < AUTO_EXPAND_PROJECT_COUNT
        || list.some((t) => t.channelId === activeChannelId)
        || activeDraftProjectId === project.id
      ) {
        set.add(project.id)
      }
    }
    return set
  }, [activeChannelId, activeDraftProjectId, orderedProjects, threadsByProject])

  const isProjectCollapsed = useCallback((projectId: string) => {
    if (filtering) return false
    if (activeDraftProjectId === projectId) return false
    if (projectId in collapseOverrides) return Boolean(collapseOverrides[projectId])
    if (orderedProjects.length <= AUTO_EXPAND_PROJECT_COUNT) return false
    return !autoExpandedProjectIds.has(projectId)
  }, [activeDraftProjectId, autoExpandedProjectIds, collapseOverrides, filtering, orderedProjects.length])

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
      if (!targetThread.pinnedAt && !targetThread.archivedAt) onTogglePinThread(targetThread)
      return
    }
    if (action.type === "unpin-thread") {
      if (targetThread.pinnedAt) onTogglePinThread(targetThread)
      return
    }
    if (action.type === "archive-thread") {
      if (!targetThread.archivedAt) onToggleArchiveThread(targetThread)
    }
  }, [onToggleArchiveThread, onTogglePinThread, setProjectOrder, setThreadGroupOrder, threadById])

  const dndController = useWorkSidebarDndController({
    context: dndContext,
    onAction: handleDndAction,
  })

  const showArchivedOpen = archivedOpen || (filtering && archivedThreads.length > 0)
  const handleToggleArchivedOpen = useCallback(() => {
    setArchivedOpen((prev) => !prev)
  }, [])

  const multiMachine = machines.length > 1
  const emptyFiltered =
    filtering
    && orderedProjects.length === 0
    && scratchThreads.length === 0
    && archivedThreads.length === 0
    && !activeDraftProjectId
    && !activeDraftInScratch

  const resolveContextLabel = useCallback((thread: WorkThreadSummary) => {
    const scope = thread.projectId
      ? (projectMap.get(thread.projectId)?.name ?? "Folder")
      : "Ideas"
    return `${scope} · ${compactRuntimeLabel(thread.runtime)}`
  }, [projectMap])

  return (
    <aside data-testid={tid.workThreadsSidebar} className="@container/sidebar-list flex min-h-0 min-w-0 flex-1 flex-col">
      <header
        data-slot="work-threads-sidebar-header"
        className="relative flex h-12 shrink-0 items-center gap-1 border-b border-border/40 px-2"
      >
        <div className="flex h-11 min-w-0 max-w-full items-center gap-2 rounded-md px-2 sm:h-auto sm:py-1">
          <span
            data-slot="work-threads-sidebar-title"
            className="min-w-0 truncate pr-1 font-brand leading-none font-bold text-foreground"
            style={SIDEBAR_TITLE_STYLE}
          >
            Workbench
          </span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {onOpenHelp ? (
            <IconButton
              type="button"
              variant="ghost"
              size="icon"
              tooltip="How Workbench works"
              aria-label="How Workbench works"
              className="grid size-11 shrink-0 place-items-center rounded-md text-muted-foreground sm:size-7 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              onClick={onOpenHelp}
            >
              <HelpCircle className="size-4" />
            </IconButton>
          ) : null}
          <IconButton
            type="button"
            variant="ghost"
            size="icon"
            data-testid={tid.workThreadsNewButton}
            tooltip={defaultMachine ? "New thread" : "Connect a machine first"}
            className="grid size-11 shrink-0 place-items-center rounded-md text-muted-foreground sm:size-7 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            onClick={onNewScratchThread}
          >
            <Plus className="size-4" />
          </IconButton>
        </div>
      </header>

      {showFilterBar && !isPending && !isError && (
        <div className="flex shrink-0 items-center gap-1.5 px-2 pt-1.5 pb-0.5 sm:pt-2 sm:pb-1">
          <div className="relative flex min-w-0 flex-1 items-center">
            <Search className="pointer-events-none absolute left-2 size-3.5 text-muted-foreground/70" aria-hidden="true" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter threads…"
              aria-label="Filter threads"
              data-testid="work-threads-filter-input"
              className="h-7.5 min-h-7.5 w-full rounded-md border border-border/70 bg-background/60 pr-7 pl-7 text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none sm:h-7 sm:min-h-0 sm:pr-6"
            />
            {searchQuery.length > 0 && (
              <IconButton
                type="button"
                variant="ghost"
                size="icon-xs"
                tooltip="Clear filter"
                onClick={() => setSearchQuery("")}
                className="absolute right-0.5 size-6 text-muted-foreground hover:text-foreground sm:right-1 sm:size-5"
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
                "inline-flex h-7.5 min-h-7.5 shrink-0 items-center gap-1 rounded-md border px-2 font-mono text-xs tabular-nums transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:h-7 sm:min-h-0",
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

      <WorkSidebarDndContext.Provider value={dndController}>
        <ScrollAreaRoot className="flex min-h-0 flex-1 flex-col">
          <ScrollAreaViewport
            ref={scrollViewportRef}
            data-testid="work-threads-sidebar-scroll"
            className="min-h-0 flex-1 overflow-x-clip overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4 px-2 pt-1 pb-3 sm:pt-2 sm:pb-4"
          >
            <ScrollAreaContent className="flex min-h-full shrink-0 flex-col">
              {isError ? (
                <div className="flex flex-col items-center gap-2 px-3 py-6 text-center text-xs text-muted-foreground">
                  <p>Couldn&apos;t load threads.</p>
                  <button type="button" onClick={onRetry} className="font-medium text-primary hover:underline">Retry</button>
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
                <WorkThreadsSidebarVirtualList
                  scrollViewportRef={scrollViewportRef}
                  workingThreads={EMPTY_THREADS}
                  workingWaitingCount={0}
                  pinnedThreads={pinnedThreads}
                  orderedProjects={orderedProjects}
                  threadsByProject={threadsByProject}
                  scratchThreadsCount={scratchThreads.length}
                  visibleScratch={visibleScratch}
                  archivedThreads={EMPTY_THREADS}
                  projectsCount={projects.length}
                  activeChannelId={activeChannelId}
                  activeDraftProjectId={activeDraftProjectId}
                  activeDraftInScratch={activeDraftInScratch}
                  unreadChannelIds={unreadChannelIds}
                  machineMap={machineMap}
                  hasDefaultMachine={Boolean(defaultMachine)}
                  multiMachine={multiMachine}
                  filtering={filtering}
                  createDisabled={false}
                  scratchExpanded={scratchExpanded}
                  showArchivedOpen={false}
                  expandedCaps={expandedCaps}
                  isProjectCollapsed={isProjectCollapsed}
                  resolveContextLabel={resolveContextLabel}
                  onOpenAddProject={onOpenAddProject}
                  onToggleCollapse={handleToggleCollapse}
                  onToggleCap={handleToggleCap}
                  onToggleScratchExpanded={setScratchExpanded}
                  onToggleArchivedOpen={handleToggleArchivedOpen}
                  onNewThread={onNewThread}
                  onNewScratchThread={onNewScratchThread}
                  onDeleteProject={onDeleteProject}
                  onSelectThread={onSelectThread}
                  onRenameThread={onRenameThread}
                  onTogglePinThread={onTogglePinThread}
                  onToggleArchiveThread={onToggleArchiveThread}
                  onDeleteThread={onDeleteThread}
                />
              )}
            </ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollBar orientation="vertical" />
        </ScrollAreaRoot>

        {!isPending && !isError && !emptyFiltered && archivedThreads.length > 0 && (
          <div
            data-slot="work-archived-footer"
            className="shrink-0 border-t border-border/40 px-2 py-1"
          >
            <ArchivedSectionHeaderRow
              count={archivedThreads.length}
              open={showArchivedOpen}
              hasTopGap={false}
              onToggleOpen={handleToggleArchivedOpen}
            />
            <div
              aria-hidden={!showArchivedOpen}
              inert={!showArchivedOpen || undefined}
              className={cn(
                showArchivedOpen ? "alook-fade-in" : "hidden",
              )}
            >
              {showArchivedOpen ? (
                <ScrollArea
                  className="max-h-48"
                  viewportClassName="overscroll-contain scroll-fade-y scroll-fade-4"
                >
                  <div className="flex flex-col gap-0.5 pt-0.5">
                    {archivedThreads.map((thread) => (
                      <ThreadRow
                        key={thread.channelId}
                        thread={thread}
                        active={thread.channelId === activeChannelId}
                        secondaryActive={false}
                        contextLabel={resolveContextLabel(thread)}
                        section="archived"
                        onSelect={onSelectThread}
                        onRename={onRenameThread}
                        onTogglePin={onTogglePinThread}
                        onToggleArchive={onToggleArchiveThread}
                        onDelete={onDeleteThread}
                      />
                    ))}
                  </div>
                </ScrollArea>
              ) : (
                archivedThreads.map((thread) => (
                  <div
                    key={thread.channelId}
                    data-testid={tid.workThreadRow(thread.channelId)}
                    data-archived="true"
                  />
                ))
              )}
            </div>
          </div>
        )}
      </WorkSidebarDndContext.Provider>

      {children}
    </aside>
  )
}

export function WorkThreadsSidebarView(props: WorkThreadsSidebarViewProps) {
  return (
    <CommunityDndProvider>
      <WorkThreadsSidebarViewBody {...props} />
    </CommunityDndProvider>
  )
}

type WorkThreadsSidebarProps = {
  activeChannelId: string | null
  onSelectThread: (channelId: string) => void
  onDeletedActiveThread?: (nextChannelId: string | null) => void
  onOpenMachines?: () => void
}

export function WorkThreadsSidebar({
  activeChannelId,
  onSelectThread,
  onDeletedActiveThread,
  onOpenMachines,
}: WorkThreadsSidebarProps) {
  const threadsQuery = useWorkThreads()
  const { machines } = useMachines()
  const updateThread = useUpdateWorkThread()
  const deleteThread = useDeleteWorkThread()
  const deleteProject = useDeleteWorkProject()
  const { collapseOverrides, setProjectCollapsed } = useWorkProjectCollapseOverrides()
  const { projectOrder, threadOrderByGroup, setProjectOrder, setThreadGroupOrder } = useWorkSidebarOrderPrefs()
  const { scheduleUndo } = useWorkUndoAction()
  const [addProjectOpen, setAddProjectOpen] = useState(false)

  const machineMap = useMemo(() => new Map(machines.map((m) => [m.id, m])), [machines])
  const defaultMachine = useMemo(() => machines.find((m) => isPresenceOnline(m.status)) ?? machines[0], [machines])
  const projects = threadsQuery.data?.projects ?? EMPTY_PROJECTS
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects])
  const threads = threadsQuery.data?.threads ?? EMPTY_THREADS
  const draftProjectId = useWorkDraftProjectId()
  const isDraftActive = activeChannelId === WORK_DRAFT_CHANNEL_ID
  const activeDraftProjectId = isDraftActive && draftProjectId && projectMap.has(draftProjectId)
    ? draftProjectId
    : null
  const activeDraftInScratch = isDraftActive && activeDraftProjectId === null

  const { unreadChannelIds: localUnreadChannelIds, markThreadSeen } = useWorkThreadUnread(threads, activeChannelId)
  const attentionScopes = useWorkThreadAttentionScopes()
  const unreadChannelIds = useMemo<ReadonlySet<string>>(() => {
    let extra: Set<string> | null = null
    for (const scope of attentionScopes) {
      if (scope.needsInput || scope.channelId === activeChannelId) continue
      if (!(scope.ordinaryUnread || Boolean(scope.passiveUnread) || scope.attentionCount > 0)) continue
      if (localUnreadChannelIds.has(scope.channelId)) continue
      if (!extra) extra = new Set(localUnreadChannelIds)
      extra.add(scope.channelId)
    }
    return extra ?? localUnreadChannelIds
  }, [activeChannelId, attentionScopes, localUnreadChannelIds])
  const activeThreadsAll = useMemo(() => threads.filter((t) => !t.archivedAt), [threads])

  const onSelectThreadRef = useLatestRef(onSelectThread)
  const onDeletedActiveThreadRef = useLatestRef(onDeletedActiveThread)
  const onOpenMachinesRef = useLatestRef(onOpenMachines)
  const activeChannelIdRef = useLatestRef(activeChannelId)
  const activeThreadsAllRef = useLatestRef(activeThreadsAll)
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
    openWorkDraftForTarget({
      projectId: project?.id ?? null,
      machineId: project?.machineId ?? null,
      cwd: project?.cwd ?? null,
      gitBranch: project?.gitBranch ?? null,
      runtime: project?.defaultRuntime ?? null,
      model: project?.defaultModel ?? null,
      effort: project?.defaultEffort ?? null,
      targetMachine,
      recentThreads: activeThreadsAllRef.current,
    })
    onSelectThreadRef.current(WORK_DRAFT_CHANNEL_ID)
  }, [activeThreadsAllRef, newThreadTargetRef, onSelectThreadRef])

  const handleNewScratchThread = useCallback(() => {
    if (!newThreadTargetRef.current.defaultMachine) {
      onOpenMachinesRef.current?.()
      return
    }
    handleNewThread()
  }, [handleNewThread, newThreadTargetRef, onOpenMachinesRef])

  const handleDeleteProject = useCallback((projectId: string) => {
    deleteProjectRef.current.mutate(projectId, { onError: (e) => toastApiError(e, "Failed to remove folder") })
  }, [deleteProjectRef])

  const handleRenameThread = useCallback((channelId: string, title: string) => {
    updateThreadRef.current.mutate(
      { channelId, title },
      { onError: (error) => toastApiError(error, "Failed to rename thread") },
    )
  }, [updateThreadRef])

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
            scheduleUndo("Thread archived", () => {
              void updateThreadRef.current.mutateAsync({ channelId: thread.channelId, archived: false })
                .then(() => {
                  if (isActiveNow) onSelectThreadRef.current(thread.channelId)
                })
                .catch((err) => {
                  toastApiError(err, "Failed to restore thread")
                })
            })
            if (isActiveNow) {
              const remainingActive = activeThreadsAllRef.current.filter((t) => t.channelId !== thread.channelId)
              onDeletedActiveThreadRef.current?.(remainingActive[0]?.channelId ?? null)
            }
          }
        },
        onError: (error) => toastApiError(error, nextArchived ? "Failed to archive thread" : "Failed to unarchive thread"),
      },
    )
  }, [activeChannelIdRef, activeThreadsAllRef, onDeletedActiveThreadRef, onSelectThreadRef, scheduleUndo, updateThreadRef])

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

  const [helpOpen, setHelpOpen] = useState(false)
  const handleOpenAddProject = useCallback(() => setAddProjectOpen(true), [])
  const handleOpenHelp = useCallback(() => setHelpOpen(true), [])
  const handleRetry = useCallback(() => { void threadsQuery.refetch() }, [threadsQuery])

  return (
    <WorkThreadsSidebarView
      projects={projects} threads={threads} machines={machines} activeChannelId={activeChannelId}
      activeDraftProjectId={activeDraftProjectId} activeDraftInScratch={activeDraftInScratch}
      unreadChannelIds={unreadChannelIds} collapseOverrides={collapseOverrides} projectOrder={projectOrder}
      threadOrderByGroup={threadOrderByGroup} isPending={threadsQuery.isPending && !threadsQuery.data}
      isError={threadsQuery.isError} onRetry={handleRetry} onSetProjectCollapsed={setProjectCollapsed}
      onSetProjectOrder={setProjectOrder} onSetThreadGroupOrder={setThreadGroupOrder} onSelectThread={handleSelectThread}
      onOpenAddProject={handleOpenAddProject} onNewThread={handleNewThread} onNewScratchThread={handleNewScratchThread}
      onDeleteProject={handleDeleteProject} onRenameThread={handleRenameThread} onTogglePinThread={handleTogglePinThread}
      onToggleArchiveThread={handleToggleArchiveThread} onDeleteThread={handleDeleteThread} onOpenHelp={handleOpenHelp}
    >
      <WorkbenchHelpGallery
        loadControl={overlayLoad(() => setHelpOpen(false), helpOpen)}
        open={helpOpen}
        onOpenChange={setHelpOpen}
      />
      {addProjectOpen && (
        <AddWorkProjectDialog open onOpenChange={setAddProjectOpen} machines={machines} onCreated={handleNewThread} />
      )}
    </WorkThreadsSidebarView>
  )
}
