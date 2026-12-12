"use client"

import { lazy, Suspense, useCallback, useMemo, useState } from "react"
import { isPresenceOnline, type WorkProjectSummary, type WorkThreadSummary } from "@alook/shared"
import {
  ChevronRight,
  CircleHelp,
  FolderPlus,
  Plus,
  Search,
  X,
} from "lucide-react"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { useMachines } from "@/hooks/community/use-machines"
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
  useWorkThreadUnread,
  useWorkUndoAction,
} from "@/hooks/community/use-work-threads-prefs"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { isWorkThreadActiveStatus } from "@/lib/community/ws/work-events"
import { toastApiError } from "@/lib/api/client"
import { cn } from "@/lib/utils"
import { WorkRunningBars } from "./work-running-bars"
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

function compareProjectsStable(a: WorkProjectSummary, b: WorkProjectSummary): number {
  return (
    b.createdAt.localeCompare(a.createdAt)
    || a.name.localeCompare(b.name)
    || a.id.localeCompare(b.id)
  )
}

export function WorkThreadsSidebar({ activeChannelId, onSelectThread, onDeletedActiveThread }: {
  activeChannelId: string | null
  onSelectThread: (channelId: string) => void
  onDeletedActiveThread?: (nextChannelId: string | null) => void
}) {
  const threadsQuery = useWorkThreads()
  const { machines } = useMachines()
  const createThread = useCreateWorkThread()
  const updateThread = useUpdateWorkThread()
  const deleteThread = useDeleteWorkThread()
  const deleteProject = useDeleteWorkProject()
  const { collapseOverrides, setProjectCollapsed } = useWorkProjectCollapseOverrides()
  const { scheduleUndo } = useWorkUndoAction()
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
  const projects = useMemo(() => threadsQuery.data?.projects ?? [], [threadsQuery.data?.projects])
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects])
  const threads = useMemo(() => threadsQuery.data?.threads ?? [], [threadsQuery.data?.threads])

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
      const allProjectThreads = byProject.get(project.id) ?? []
      if (!filtering) {
        filteredProjects.push(project)
        continue
      }
      const projectNameMatches = normalizedQuery.length > 0 && project.name.toLowerCase().includes(normalizedQuery)
      const matchedThreads = projectNameMatches
        ? allProjectThreads
        : allProjectThreads.filter((t) => !normalizedQuery || (t.title || "New thread").toLowerCase().includes(normalizedQuery))
      if (matchedThreads.length > 0 || (projectNameMatches && !runningOnly)) {
        byProject.set(project.id, matchedThreads)
        filteredProjects.push(project)
      }
    }

    const sortedProjects = [...filteredProjects].sort(compareProjectsStable)
    const filteredArchived = archivedThreadsAll.filter((t) => {
      if (runningOnly && !isWorkThreadActiveStatus(t.status)) return false
      return matchesThreadQuery(t)
    })

    return {
      workingThreads: working,
      pinnedThreads: pinned,
      orderedProjects: sortedProjects,
      threadsByProject: byProject,
      scratchThreads: scratch,
      archivedThreads: filteredArchived,
    }
  }, [activeThreadsAll, archivedThreadsAll, filtering, matchesThreadQuery, normalizedQuery, projects, runningOnly])

  const workingWaitingCount = useMemo(
    () => workingThreads.filter((t) => t.status === "waiting_input").length,
    [workingThreads],
  )

  const autoExpandedProjectIds = useMemo(() => {
    const set = new Set<string>()
    for (let i = 0; i < orderedProjects.length; i += 1) {
      const project = orderedProjects[i]!
      const list = threadsByProject.get(project.id) ?? []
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

  const handleToggleCollapse = useCallback((projectId: string) => {
    const currentlyCollapsed = projectId in collapseOverrides
      ? Boolean(collapseOverrides[projectId])
      : orderedProjects.length > AUTO_EXPAND_PROJECT_COUNT && !autoExpandedProjectIds.has(projectId)
    setProjectCollapsed(projectId, !currentlyCollapsed)
  }, [autoExpandedProjectIds, collapseOverrides, orderedProjects.length, setProjectCollapsed])

  const handleToggleCap = useCallback((projectId: string) => {
    setExpandedCaps((prev) => ({ ...prev, [projectId]: !prev[projectId] }))
  }, [])

  const handleSelectThread = useCallback((channelId: string) => {
    markThreadSeen(channelId)
    onSelectThread(channelId)
  }, [markThreadSeen, onSelectThread])

  const handleNewThread = useCallback(async (project?: WorkProjectSummary) => {
    const targetMachine = (project?.machineId ? machineMap.get(project.machineId) : undefined) ?? defaultMachine
    try {
      const { thread } = await createThread.mutateAsync({
        projectId: project?.id ?? null,
        machineId: project?.machineId ?? targetMachine?.id ?? null,
        cwd: project?.cwd ?? null,
        runtime: project?.defaultRuntime ?? pickDefaultWorkRuntime(targetMachine),
        model: project?.defaultModel ?? null,
        effort: project?.defaultEffort ?? null,
      })
      if (project) setProjectCollapsed(project.id, false)
      handleSelectThread(thread.channelId)
    } catch (error) {
      toastApiError(error, "Failed to create thread")
    }
  }, [createThread, defaultMachine, handleSelectThread, machineMap, setProjectCollapsed])

  const handleDeleteProject = useCallback((projectId: string) => {
    deleteProject.mutate(projectId, { onError: (e) => toastApiError(e, "Failed to remove project") })
  }, [deleteProject])

  const handleTogglePinThread = useCallback((thread: WorkThreadSummary) => {
    const nextPinned = !thread.pinnedAt
    updateThread.mutate(
      { channelId: thread.channelId, pinned: nextPinned },
      {
        onSuccess: () => {
          if (!nextPinned) {
            scheduleUndo("Thread unpinned", () => {
              updateThread.mutate(
                { channelId: thread.channelId, pinned: true },
                { onError: (err) => toastApiError(err, "Failed to restore pin") },
              )
            })
          }
        },
        onError: (error) => toastApiError(error, nextPinned ? "Failed to pin thread" : "Failed to unpin thread"),
      },
    )
  }, [scheduleUndo, updateThread])

  const handleToggleArchiveThread = useCallback((thread: WorkThreadSummary) => {
    const nextArchived = !thread.archivedAt
    const remainingActive = activeThreadsAll.filter((t) => t.channelId !== thread.channelId)
    updateThread.mutate(
      { channelId: thread.channelId, archived: nextArchived },
      {
        onSuccess: () => {
          if (nextArchived) {
            if (thread.channelId === activeChannelId) {
              onDeletedActiveThread?.(remainingActive[0]?.channelId ?? null)
            }
            scheduleUndo("Thread archived", () => {
              updateThread.mutate(
                { channelId: thread.channelId, archived: false },
                { onError: (err) => toastApiError(err, "Failed to restore thread") },
              )
            })
          }
        },
        onError: (error) => toastApiError(error, nextArchived ? "Failed to archive thread" : "Failed to unarchive thread"),
      },
    )
  }, [activeChannelId, activeThreadsAll, onDeletedActiveThread, scheduleUndo, updateThread])

  const handleDeleteThread = useCallback((channelId: string) => {
    const remaining = activeThreadsAll.filter((t) => t.channelId !== channelId)
    deleteThread.mutate(channelId, {
      onSuccess: () => { if (channelId === activeChannelId) onDeletedActiveThread?.(remaining[0]?.channelId ?? null) },
      onError: (error) => toastApiError(error, "Failed to delete thread"),
    })
  }, [activeChannelId, activeThreadsAll, deleteThread, onDeletedActiveThread])

  const visibleScratch = useMemo(
    () => computeVisibleThreads(scratchThreads, activeChannelId, scratchExpanded || filtering),
    [activeChannelId, filtering, scratchExpanded, scratchThreads],
  )

  const activeThreadIsArchived = useMemo(
    () => Boolean(activeChannelId && archivedThreadsAll.some((t) => t.channelId === activeChannelId)),
    [activeChannelId, archivedThreadsAll],
  )
  const manualArchivedOpen =
    archivedToggleOverride && archivedToggleOverride.forActiveChannelId === activeChannelId
      ? archivedToggleOverride.open
      : activeThreadIsArchived
  const showArchivedOpen = (filtering && archivedThreads.length > 0) || manualArchivedOpen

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
        <ScrollAreaViewport className="flex min-h-0 flex-1 flex-col overflow-x-clip overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4 px-2 pt-1.5 pb-4">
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
                        onSelect={handleSelectThread}
                        onTogglePin={handleTogglePinThread}
                        onToggleArchive={handleToggleArchiveThread}
                        onDelete={handleDeleteThread}
                      />
                    ))}
                  </div>
                )}

                {pinnedThreads.length > 0 && (
                  <div data-testid="work-pinned-section" className="flex flex-col gap-0.5">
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
                        onSelect={handleSelectThread}
                        onTogglePin={handleTogglePinThread}
                        onToggleArchive={handleToggleArchiveThread}
                        onDelete={handleDeleteThread}
                      />
                    ))}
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
                      onClick={() => setAddProjectOpen(true)}
                    >
                      <FolderPlus className="size-3.5" />
                    </IconButton>
                  </div>
                  {orderedProjects.length === 0 && !filtering ? (
                    <button
                      type="button"
                      onClick={() => setAddProjectOpen(true)}
                      className="flex min-h-8 items-center gap-2 rounded-md px-2 py-1 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent/50 hover:text-foreground"
                    >
                      <FolderPlus className="size-3.5 shrink-0 opacity-75" /><span>Add a repo folder…</span>
                    </button>
                  ) : orderedProjects.map((project) => (
                    <ProjectGroup
                      key={project.id}
                      project={project}
                      threads={threadsByProject.get(project.id) ?? []}
                      activeChannelId={activeChannelId}
                      unreadChannelIds={unreadChannelIds}
                      machine={project.machineId ? machineMap.get(project.machineId) : undefined}
                      multiMachine={multiMachine}
                      collapsed={isProjectCollapsed(project.id)}
                      expandedCap={Boolean(expandedCaps[project.id])}
                      filtering={filtering}
                      createDisabled={createThread.isPending}
                      onToggleCollapse={handleToggleCollapse}
                      onToggleCap={handleToggleCap}
                      onNewThread={(p) => { void handleNewThread(p) }}
                      onDeleteProject={handleDeleteProject}
                      onSelectThread={handleSelectThread}
                      onTogglePinThread={handleTogglePinThread}
                      onToggleArchiveThread={handleToggleArchiveThread}
                      onDeleteThread={handleDeleteThread}
                    />
                  ))}
                </div>

                {(!filtering || scratchThreads.length > 0) && (
                  <div className="flex flex-col gap-0.5">
                    <div data-slot="dm-sidebar-contacts-header" className="flex items-center justify-between px-2 pt-0.5 pb-1 text-xs font-semibold text-muted-foreground/80 select-none">
                      <span>Scratch</span>
                      <IconButton
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        data-testid="work-new-scratch-button"
                        tooltip={defaultMachine ? "New scratch thread" : "Connect a machine first"}
                        tooltipWhenDisabled
                        disabled={createThread.isPending || !defaultMachine}
                        className="-mr-1 size-6 rounded-md text-muted-foreground hover:text-foreground"
                        onClick={() => { void handleNewThread() }}
                      >
                        <Plus className="size-3.5" />
                      </IconButton>
                    </div>
                    {scratchThreads.length === 0 && projects.length === 0 ? (
                      <button
                        type="button"
                        disabled={createThread.isPending || !defaultMachine}
                        onClick={() => { void handleNewThread() }}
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
                            onSelect={handleSelectThread}
                            onTogglePin={handleTogglePinThread}
                            onToggleArchive={handleToggleArchiveThread}
                            onDelete={handleDeleteThread}
                          />
                        ))}
                        {visibleScratch.hiddenCount > 0 && (
                          <button
                            type="button"
                            onClick={() => setScratchExpanded(true)}
                            className="flex h-7 items-center rounded-md px-2 text-left text-xs font-medium text-muted-foreground/80 transition-colors hover:bg-sidebar-accent/40 hover:text-foreground"
                          >
                            Show {visibleScratch.hiddenCount} more
                          </button>
                        )}
                        {scratchExpanded && !filtering && scratchThreads.length > DEFAULT_VISIBLE_THREADS && (
                          <button
                            type="button"
                            onClick={() => setScratchExpanded(false)}
                            className="flex h-7 items-center rounded-md px-2 text-left text-xs font-medium text-muted-foreground/75 transition-colors hover:bg-sidebar-accent/40 hover:text-foreground"
                          >
                            Show less
                          </button>
                        )}
                      </>
                    )}
                  </div>
                )}

                {archivedThreads.length > 0 && (
                  <div data-testid="work-archived-section" className="flex flex-col gap-0.5">
                    <button
                      type="button"
                      aria-expanded={showArchivedOpen}
                      data-testid="work-archived-toggle"
                      onClick={() => {
                        setArchivedToggleOverride({
                          forActiveChannelId: activeChannelId,
                          open: !showArchivedOpen,
                        })
                      }}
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
                            onSelect={handleSelectThread}
                            onTogglePin={handleTogglePinThread}
                            onToggleArchive={handleToggleArchiveThread}
                            onDelete={handleDeleteThread}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar orientation="vertical" />
      </ScrollAreaRoot>

      {addProjectOpen && (
        <Suspense fallback={null}>
          <AddWorkProjectDialog open onOpenChange={setAddProjectOpen} machines={machines} onCreated={(p) => { void handleNewThread(p) }} />
        </Suspense>
      )}
    </aside>
  )
}
