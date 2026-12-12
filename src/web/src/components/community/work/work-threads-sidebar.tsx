"use client"

import { lazy, memo, Suspense, useCallback, useMemo, useState } from "react"
import { isPresenceOnline, type WorkProjectSummary, type WorkThreadSummary } from "@alook/shared"
import { ChevronDown, ChevronRight, Folder, FolderPlus, Plus, Trash2 } from "lucide-react"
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

const ThreadRow = memo(function ThreadRow({ thread, active, machine, showMachine, onSelect, onDelete }: {
  thread: WorkThreadSummary; active: boolean; machine?: MachineSummary; showMachine?: boolean; onSelect: (id: string) => void; onDelete: (id: string) => void
}) {
  const isRunning = thread.status === "running"
  return (
    <ContextMenu>
      <ContextMenuTrigger render={<div className="w-full" />}>
        <CommunityNavigationLink
          href={workThreadHref(thread.channelId)}
          active={active}
          prefetchMode="intent"
          data-testid={`work-thread-row-${thread.channelId}`}
          onActivate={() => onSelect(thread.channelId)}
          className={cn(
            "group flex min-h-11 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-8",
            active ? "bg-sidebar-accent text-foreground" : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
          )}
        >
          <span className="flex size-4 shrink-0 items-center justify-center">
            {isRunning ? <WorkRunningBars size="sm" /> : <ProviderLogo provider={thread.runtime} className="size-3.5 opacity-80" />}
          </span>
          <div className="min-w-0 flex-1">
            <div className={cn("truncate text-sm leading-tight", active ? "font-medium text-foreground" : "text-foreground/85")}>{thread.title || "New thread"}</div>
            {showMachine && machine && (
              <div className="mt-0.5 flex items-center gap-1.5 truncate font-mono text-xs leading-none text-muted-foreground">
                <WorkMachineLabel online={isPresenceOnline(machine.status)} label={machine.displayName} className="max-w-full" />
              </div>
            )}
          </div>
          <span className={cn("shrink-0 font-mono text-xs tabular-nums", isRunning ? "text-(--status-online)" : "text-muted-foreground/80")}>
            {isRunning ? "now" : formatRelativeWorkTime(thread.lastMessageAt ?? thread.updatedAt)}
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

export function WorkThreadsSidebar({ activeChannelId, onSelectThread, onDeletedActiveThread }: {
  activeChannelId: string | null; onSelectThread: (channelId: string) => void; onDeletedActiveThread?: (nextChannelId: string | null) => void
}) {
  const threadsQuery = useWorkThreads()
  const { machines } = useMachines()
  const createThread = useCreateWorkThread()
  const deleteThread = useDeleteWorkThread()
  const deleteProject = useDeleteWorkProject()
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [addProjectOpen, setAddProjectOpen] = useState(false)

  const machineMap = useMemo(() => new Map(machines.map((m) => [m.id, m])), [machines])
  const defaultMachine = useMemo(() => machines.find((m) => isPresenceOnline(m.status)) ?? machines[0], [machines])
  const projects = useMemo(() => threadsQuery.data?.projects ?? [], [threadsQuery.data?.projects])
  const threads = useMemo(() => threadsQuery.data?.threads ?? [], [threadsQuery.data?.threads])
  const { threadsByProject, scratchThreads } = useMemo(() => {
    const byProject = new Map<string, WorkThreadSummary[]>()
    const scratch: WorkThreadSummary[] = []
    for (const thread of threads) {
      if (thread.projectId === null) {
        scratch.push(thread)
      } else {
        const list = byProject.get(thread.projectId)
        if (list) list.push(thread)
        else byProject.set(thread.projectId, [thread])
      }
    }
    return { threadsByProject: byProject, scratchThreads: scratch }
  }, [threads])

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
      if (project) setCollapsed((prev) => ({ ...prev, [project.id]: false }))
      onSelectThread(thread.channelId)
    } catch (error) {
      toastApiError(error, "Failed to create thread")
    }
  }, [createThread, defaultMachine, machineMap, onSelectThread])

  const handleDeleteThread = useCallback((channelId: string) => {
    const remaining = threads.filter((t) => t.channelId !== channelId)
    deleteThread.mutate(channelId, {
      onSuccess: () => { if (channelId === activeChannelId) onDeletedActiveThread?.(remaining[0]?.channelId ?? null) },
      onError: (error) => toastApiError(error, "Failed to delete thread"),
    })
  }, [activeChannelId, deleteThread, onDeletedActiveThread, threads])

  const isError = threadsQuery.isError
  const isPending = threadsQuery.isPending && !threadsQuery.data

  return (
    <aside data-testid="work-threads-sidebar" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <ScrollAreaRoot className="flex min-h-0 flex-1 flex-col">
        <ScrollAreaViewport className="flex min-h-0 flex-1 flex-col overflow-x-clip overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4 px-2 pt-1.5 pb-4">
          <ScrollAreaContent className="flex flex-col gap-3.5">
            {isError ? (
              <div className="flex flex-col items-center gap-2 px-3 py-6 text-center text-xs text-muted-foreground">
                <p>Couldn&apos;t load threads.</p>
                <button type="button" onClick={() => { void threadsQuery.refetch() }} className="font-medium text-primary hover:underline">Retry</button>
              </div>
            ) : isPending ? (
              <div className="flex flex-col gap-2 px-1 pt-1">
                <Skeleton className="h-5 w-20 rounded" /><Skeleton className="h-8 w-full rounded-md" /><Skeleton className="h-8 w-full rounded-md" />
              </div>
            ) : (
              <>
                <div className="flex flex-col gap-1">
                  <div data-slot="dm-sidebar-contacts-header" className="flex items-center justify-between px-2 pt-0.5 pb-1 text-xs font-semibold text-muted-foreground/80 select-none">
                    <span>Projects</span>
                    <IconButton type="button" variant="secondary" size="icon-xs" data-testid="work-add-project-button" tooltip="Add project folder" className="size-7 rounded-md border-border text-secondary-foreground sm:size-6" onClick={() => setAddProjectOpen(true)}>
                      <FolderPlus className="size-3.5" />
                    </IconButton>
                  </div>
                  {projects.length === 0 ? (
                    <button type="button" onClick={() => setAddProjectOpen(true)} className="flex min-h-9 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent/50 hover:text-foreground">
                      <FolderPlus className="size-3.5 shrink-0 opacity-75" /><span>Add a repo folder…</span>
                    </button>
                  ) : projects.map((project) => {
                    const isCollapsed = Boolean(collapsed[project.id])
                    const projectThreads = threadsByProject.get(project.id) ?? []
                    const machine = project.machineId ? machineMap.get(project.machineId) : undefined
                    return (
                      <div key={project.id} className="flex flex-col gap-0.5">
                        <ContextMenu>
                          <ContextMenuTrigger render={<div className="w-full" />}>
                            <div className="group flex min-h-10 min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent/50 hover:text-foreground sm:min-h-7.5">
                              <button type="button" onClick={() => setCollapsed((p) => ({ ...p, [project.id]: !isCollapsed }))} className="flex min-w-0 flex-1 items-center gap-1.5 text-left focus-visible:outline-none">
                                {isCollapsed ? <ChevronRight className="size-3.5 shrink-0 opacity-70" /> : <ChevronDown className="size-3.5 shrink-0 opacity-70" />}
                                <Folder className="size-3.5 shrink-0 text-primary/75" />
                                <span className="min-w-0 truncate font-semibold text-foreground/90">{project.name}</span>
                              </button>
                              {machine && (
                                <WorkMachineLabel
                                  online={isPresenceOnline(machine.status)}
                                  label={machine.displayName}
                                  dotOnly={machines.length <= 1}
                                  className={machines.length > 1 ? "max-w-20 shrink" : "shrink-0"}
                                />
                              )}
                              <IconButton type="button" variant="ghost" size="icon-xs" tooltip={`New thread in ${project.name}`} disabled={createThread.isPending} className="size-6 shrink-0 text-muted-foreground opacity-80 hover:text-foreground sm:size-5 sm:opacity-0 sm:group-hover:opacity-100" onClick={() => { void handleNewThread(project) }}>
                                <Plus className="size-3" />
                              </IconButton>
                            </div>
                          </ContextMenuTrigger>
                          <ContextMenuContent className="w-44">
                            <ContextMenuItem onClick={() => { void handleNewThread(project) }}><Plus className="size-4" /><span>New thread</span></ContextMenuItem>
                            <ContextMenuItem variant="destructive" onClick={() => deleteProject.mutate(project.id, { onError: (e) => toastApiError(e, "Failed to remove project") })}><Trash2 className="size-4" /><span>Remove project</span></ContextMenuItem>
                          </ContextMenuContent>
                        </ContextMenu>
                        {!isCollapsed && (
                          <div className="ml-3 flex flex-col gap-0.5 border-l border-border/60 pl-1.5">
                            {projectThreads.map((t) => <ThreadRow key={t.channelId} thread={t} active={t.channelId === activeChannelId} onSelect={onSelectThread} onDelete={handleDeleteThread} />)}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>

                <div className="flex flex-col gap-1">
                  <div data-slot="dm-sidebar-contacts-header" className="flex items-center justify-between px-2 pt-0.5 pb-1 text-xs font-semibold text-muted-foreground/80 select-none">
                    <span>Scratch</span>
                    <IconButton
                      type="button"
                      variant="secondary"
                      size="icon-xs"
                      data-testid="work-new-scratch-button"
                      tooltip={defaultMachine ? "New scratch thread" : "Connect a machine first"}
                      tooltipWhenDisabled
                      disabled={createThread.isPending || !defaultMachine}
                      className="size-7 rounded-md border-border text-secondary-foreground sm:size-6"
                      onClick={() => { void handleNewThread() }}
                    >
                      <Plus className="size-3.5" />
                    </IconButton>
                  </div>
                  {scratchThreads.length === 0 ? (
                    <button type="button" disabled={createThread.isPending || !defaultMachine} onClick={() => { void handleNewThread() }} className="flex min-h-9 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent/50 hover:text-foreground disabled:opacity-50">
                      <Plus className="size-3.5 shrink-0 opacity-75" /><span>{defaultMachine ? "Start a quick thread…" : "Connect a machine first…"}</span>
                    </button>
                  ) : scratchThreads.map((t) => (
                    <ThreadRow key={t.channelId} thread={t} active={t.channelId === activeChannelId} machine={t.machineId ? machineMap.get(t.machineId) : undefined} showMachine={machines.length > 1} onSelect={onSelectThread} onDelete={handleDeleteThread} />
                  ))}
                </div>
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
