"use client"

import { lazy, memo, Suspense, useCallback, useMemo, useState } from "react"
import { isPresenceOnline, type WorkProjectSummary, type WorkThreadSummary } from "@alook/shared"
import { AlertCircle, ChevronRight, FolderPlus, Plus, Search, Trash2, X } from "lucide-react"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { CommunityNavigationLink } from "@/components/community/shell/community-navigation-link"
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { useMachines, type MachineSummary } from "@/hooks/community/use-machines"
import { pickDefaultWorkRuntime, useCreateWorkThread, useDeleteWorkProject, useDeleteWorkThread, useWorkThreads } from "@/hooks/community/use-work-threads"
import { workThreadHref } from "@/lib/community/navigation/community-route"
import { toastApiError } from "@/lib/api/client"
import { cn } from "@/lib/utils"
import { formatRelativeWorkTime, WorkMachineLabel, WorkRunningBars } from "./work-running-bars"

const AddWorkProjectDialog = lazy(() =>
  import("./add-work-project-dialog").then((mod) => ({ default: mod.AddWorkProjectDialog })),
)

const DEFAULT_VISIBLE_THREADS = 5
const AUTO_EXPAND_PROJECT_COUNT = 4
const FILTER_BAR_PROJECT_THRESHOLD = 4
const FILTER_BAR_THREAD_THRESHOLD = 8

function computeVisibleThreads(
  list: readonly WorkThreadSummary[],
  activeChannelId: string | null,
  expanded: boolean,
): { visible: WorkThreadSummary[]; hiddenCount: number } {
  if (expanded || list.length <= DEFAULT_VISIBLE_THREADS) {
    return { visible: [...list], hiddenCount: 0 }
  }
  const visible = list.slice(0, DEFAULT_VISIBLE_THREADS)
  if (activeChannelId && !visible.some((t) => t.channelId === activeChannelId)) {
    const activeThread = list.find((t) => t.channelId === activeChannelId)
    if (activeThread) visible[DEFAULT_VISIBLE_THREADS - 1] = activeThread
  }
  return { visible, hiddenCount: list.length - visible.length }
}

const ThreadRow = memo(function ThreadRow({ thread, active, machine, showMachine, onSelect, onDelete }: {
  thread: WorkThreadSummary
  active: boolean
  machine?: MachineSummary
  showMachine?: boolean
  onSelect: (id: string) => void
  onDelete: (id: string) => void
}) {
  const isRunning = thread.status === "running"
  const isFailed = thread.status === "failed"
  const trailingLabel = isRunning ? "now" : formatRelativeWorkTime(thread.lastMessageAt ?? thread.updatedAt)

  return (
    <ContextMenu>
      <ContextMenuTrigger render={<div className="w-full" />}>
        <CommunityNavigationLink
          href={workThreadHref(thread.channelId)}
          active={active}
          prefetchMode="intent"
          data-slot="work-thread-row"
          data-active={active ? "true" : undefined}
          data-testid={`work-thread-row-${thread.channelId}`}
          onActivate={() => onSelect(thread.channelId)}
          className={cn(
            "group flex min-h-10 w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-7.5",
            active ? "bg-sidebar-accent text-foreground" : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
          )}
        >
          <span className="flex size-3.5 shrink-0 items-center justify-center">
            {isRunning ? (
              <WorkRunningBars size="sm" />
            ) : isFailed ? (
              <AlertCircle className="size-3.5 text-destructive" aria-label="Failed" />
            ) : (
              <ProviderLogo provider={thread.runtime} className="size-3.5 opacity-75" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className={cn("truncate text-xs leading-snug", active ? "font-semibold text-foreground" : "font-medium text-foreground/85")}>
              {thread.title || "New thread"}
            </div>
            {showMachine && machine && (
              <div className="mt-0.5 flex items-center gap-1 truncate font-mono text-xs leading-none text-muted-foreground/75">
                <WorkMachineLabel online={isPresenceOnline(machine.status)} label={machine.displayName} className="max-w-full" />
              </div>
            )}
          </div>
          <span
            className={cn(
              "shrink-0 font-mono text-xs tabular-nums",
              isRunning ? "text-(--status-online)" : isFailed ? "text-destructive/80" : "text-muted-foreground/65",
            )}
          >
            {trailingLabel}
          </span>
        </CommunityNavigationLink>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-44">
        <ContextMenuItem variant="destructive" onClick={() => onDelete(thread.channelId)}>
          <Trash2 className="size-4" /><span>Delete thread</span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
})

const ProjectGroup = memo(function ProjectGroup({
  project,
  threads,
  activeChannelId,
  machine,
  multiMachine,
  collapsed,
  expandedCap,
  filtering,
  createDisabled,
  onToggleCollapse,
  onToggleCap,
  onNewThread,
  onDeleteProject,
  onSelectThread,
  onDeleteThread,
}: {
  project: WorkProjectSummary
  threads: readonly WorkThreadSummary[]
  activeChannelId: string | null
  machine?: MachineSummary
  multiMachine: boolean
  collapsed: boolean
  expandedCap: boolean
  filtering: boolean
  createDisabled: boolean
  onToggleCollapse: (projectId: string) => void
  onToggleCap: (projectId: string) => void
  onNewThread: (project: WorkProjectSummary) => void
  onDeleteProject: (projectId: string) => void
  onSelectThread: (channelId: string) => void
  onDeleteThread: (channelId: string) => void
}) {
  const runningCount = useMemo(() => threads.filter((t) => t.status === "running").length, [threads])
  const failedCount = useMemo(() => threads.filter((t) => t.status === "failed").length, [threads])
  const machineOnline = machine ? isPresenceOnline(machine.status) : true
  const { visible, hiddenCount } = useMemo(
    () => computeVisibleThreads(threads, activeChannelId, expandedCap || filtering),
    [activeChannelId, expandedCap, filtering, threads],
  )

  return (
    <div data-slot="work-project-group" className="flex flex-col gap-0.5">
      <ContextMenu>
        <ContextMenuTrigger render={<div className="w-full" />}>
          <div className="group flex min-h-9 min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-foreground sm:min-h-7.5">
            <button
              type="button"
              aria-expanded={!collapsed}
              onClick={() => onToggleCollapse(project.id)}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <ChevronRight
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-150",
                  !collapsed && "rotate-90",
                )}
              />
              <span className="min-w-0 truncate font-semibold text-foreground/90">{project.name}</span>
            </button>
            {machine && (multiMachine || !machineOnline) && (
              <WorkMachineLabel
                online={machineOnline}
                label={machine.displayName}
                dotOnly={!multiMachine}
                className={multiMachine ? "max-w-18 shrink text-muted-foreground/70" : "shrink-0"}
              />
            )}
            <div className="flex shrink-0 items-center justify-end">
              <div className="flex items-center gap-1.5 group-focus-within:hidden group-hover:hidden">
                {runningCount > 0 && collapsed && (
                  <span className="inline-flex items-center gap-1 font-mono text-xs tabular-nums text-(--status-online)" aria-label={`${runningCount} running`}>
                    <WorkRunningBars size="sm" />
                    <span>{runningCount}</span>
                  </span>
                )}
                {runningCount === 0 && failedCount > 0 && collapsed && (
                  <span className="size-1.5 shrink-0 rounded-full bg-destructive" aria-label={`${failedCount} failed`} />
                )}
                {threads.length > 0 && (
                  <span className="font-mono text-xs tabular-nums text-muted-foreground/65">{threads.length}</span>
                )}
              </div>
              <IconButton
                type="button"
                variant="ghost"
                size="icon-xs"
                tooltip={`New thread in ${project.name}`}
                disabled={createDisabled}
                className="-mr-1 hidden size-6 shrink-0 text-muted-foreground group-focus-within:inline-flex group-hover:inline-flex hover:text-foreground sm:size-5"
                onClick={() => onNewThread(project)}
              >
                <Plus className="size-3.5" />
              </IconButton>
            </div>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-44">
          <ContextMenuItem onClick={() => onNewThread(project)}><Plus className="size-4" /><span>New thread</span></ContextMenuItem>
          <ContextMenuItem variant="destructive" onClick={() => onDeleteProject(project.id)}><Trash2 className="size-4" /><span>Remove project</span></ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      {!collapsed && threads.length > 0 && (
        <div className="relative flex flex-col gap-0.5 pl-5 before:pointer-events-none before:absolute before:inset-y-1 before:left-3.5 before:w-px before:bg-border/60">
          {visible.map((t) => (
            <ThreadRow
              key={t.channelId}
              thread={t}
              active={t.channelId === activeChannelId}
              onSelect={onSelectThread}
              onDelete={onDeleteThread}
            />
          ))}
          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={() => onToggleCap(project.id)}
              className="flex h-7 items-center rounded-md px-2 text-left text-xs font-medium text-muted-foreground/80 transition-colors hover:bg-sidebar-accent/40 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              Show {hiddenCount} more
            </button>
          )}
          {expandedCap && !filtering && threads.length > DEFAULT_VISIBLE_THREADS && (
            <button
              type="button"
              onClick={() => onToggleCap(project.id)}
              className="flex h-7 items-center rounded-md px-2 text-left text-xs font-medium text-muted-foreground/75 transition-colors hover:bg-sidebar-accent/40 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              Show less
            </button>
          )}
        </div>
      )}
    </div>
  )
})

export function WorkThreadsSidebar({ activeChannelId, onSelectThread, onDeletedActiveThread }: {
  activeChannelId: string | null
  onSelectThread: (channelId: string) => void
  onDeletedActiveThread?: (nextChannelId: string | null) => void
}) {
  const threadsQuery = useWorkThreads()
  const { machines } = useMachines()
  const createThread = useCreateWorkThread()
  const deleteThread = useDeleteWorkThread()
  const deleteProject = useDeleteWorkProject()
  const [collapseOverrides, setCollapseOverrides] = useState<Record<string, boolean>>({})
  const [expandedCaps, setExpandedCaps] = useState<Record<string, boolean>>({})
  const [scratchExpanded, setScratchExpanded] = useState(false)
  const [searchQuery, setSearchQuery] = useState("")
  const [runningOnly, setRunningOnly] = useState(false)
  const [addProjectOpen, setAddProjectOpen] = useState(false)

  const machineMap = useMemo(() => new Map(machines.map((m) => [m.id, m])), [machines])
  const defaultMachine = useMemo(() => machines.find((m) => isPresenceOnline(m.status)) ?? machines[0], [machines])
  const projects = useMemo(() => threadsQuery.data?.projects ?? [], [threadsQuery.data?.projects])
  const threads = useMemo(() => threadsQuery.data?.threads ?? [], [threadsQuery.data?.threads])

  const runningCount = useMemo(() => threads.filter((t) => t.status === "running").length, [threads])
  const showFilterBar =
    projects.length >= FILTER_BAR_PROJECT_THRESHOLD
    || threads.length >= FILTER_BAR_THREAD_THRESHOLD
    || searchQuery.length > 0
    || runningOnly

  const normalizedQuery = searchQuery.trim().toLowerCase()
  const filtering = normalizedQuery.length > 0 || runningOnly

  const { orderedProjects, threadsByProject, scratchThreads } = useMemo(() => {
    const byProject = new Map<string, WorkThreadSummary[]>()
    const scratch: WorkThreadSummary[] = []
    for (const thread of threads) {
      if (runningOnly && thread.status !== "running") continue
      if (thread.projectId === null) {
        if (!normalizedQuery || (thread.title || "New thread").toLowerCase().includes(normalizedQuery)) {
          scratch.push(thread)
        }
      } else {
        const list = byProject.get(thread.projectId)
        if (list) list.push(thread)
        else byProject.set(thread.projectId, [thread])
      }
    }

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

    const latestTs = (p: WorkProjectSummary): string => {
      const first = byProject.get(p.id)?.[0]
      return first?.lastMessageAt ?? first?.updatedAt ?? p.updatedAt
    }
    const sorted = [...filteredProjects].sort((a, b) => latestTs(b).localeCompare(latestTs(a)))
    return { orderedProjects: sorted, threadsByProject: byProject, scratchThreads: scratch }
  }, [filtering, normalizedQuery, projects, runningOnly, threads])

  const autoExpandedProjectIds = useMemo(() => {
    const set = new Set<string>()
    for (let i = 0; i < orderedProjects.length; i += 1) {
      const project = orderedProjects[i]!
      const list = threadsByProject.get(project.id) ?? []
      if (
        i < AUTO_EXPAND_PROJECT_COUNT
        || list.some((t) => t.channelId === activeChannelId || t.status === "running")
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
    setCollapseOverrides((prev) => {
      const currentlyCollapsed = projectId in prev
        ? Boolean(prev[projectId])
        : orderedProjects.length > AUTO_EXPAND_PROJECT_COUNT && !autoExpandedProjectIds.has(projectId)
      return { ...prev, [projectId]: !currentlyCollapsed }
    })
  }, [autoExpandedProjectIds, orderedProjects.length])

  const handleToggleCap = useCallback((projectId: string) => {
    setExpandedCaps((prev) => ({ ...prev, [projectId]: !prev[projectId] }))
  }, [])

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
      if (project) setCollapseOverrides((prev) => ({ ...prev, [project.id]: false }))
      onSelectThread(thread.channelId)
    } catch (error) {
      toastApiError(error, "Failed to create thread")
    }
  }, [createThread, defaultMachine, machineMap, onSelectThread])

  const handleDeleteProject = useCallback((projectId: string) => {
    deleteProject.mutate(projectId, { onError: (e) => toastApiError(e, "Failed to remove project") })
  }, [deleteProject])

  const handleDeleteThread = useCallback((channelId: string) => {
    const remaining = threads.filter((t) => t.channelId !== channelId)
    deleteThread.mutate(channelId, {
      onSuccess: () => { if (channelId === activeChannelId) onDeletedActiveThread?.(remaining[0]?.channelId ?? null) },
      onError: (error) => toastApiError(error, "Failed to delete thread"),
    })
  }, [activeChannelId, deleteThread, onDeletedActiveThread, threads])

  const visibleScratch = useMemo(
    () => computeVisibleThreads(scratchThreads, activeChannelId, scratchExpanded || filtering),
    [activeChannelId, filtering, scratchExpanded, scratchThreads],
  )

  const isError = threadsQuery.isError
  const isPending = threadsQuery.isPending && !threadsQuery.data
  const multiMachine = machines.length > 1
  const emptyFiltered = filtering && orderedProjects.length === 0 && scratchThreads.length === 0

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
          {runningCount > 0 && (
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
              title="Show running threads only"
            >
              <WorkRunningBars size="sm" />
              <span>{runningCount}</span>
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
                      onSelectThread={onSelectThread}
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
                            machine={t.machineId ? machineMap.get(t.machineId) : undefined}
                            showMachine={multiMachine}
                            onSelect={onSelectThread}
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
