"use client"

import { memo, useCallback, useMemo } from "react"
import { isPresenceOnline, type WorkProjectSummary, type WorkThreadSummary } from "@alook/shared"
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ChevronRight,
  CircleHelp,
  Pin,
  PinOff,
  Plus,
  Trash2,
} from "lucide-react"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { DropLine } from "@/components/community/drop-line"
import { CommunityNavigationLink } from "@/components/community/shell/community-navigation-link"
import { useDndContextMenu } from "@/components/community/use-dnd-context-menu"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { IconButton } from "@/components/ui/icon-button"
import type { MachineSummary } from "@/hooks/community/use-machines"
import {
  useWorkSidebarDropZone,
  useWorkSidebarSortableRow,
} from "@/hooks/community/use-work-threads-dnd"
import { workThreadHref } from "@/lib/community/navigation/community-route"
import { cn } from "@/lib/utils"
import { formatRelativeWorkTime, WorkMachineLabel, WorkRunningBars } from "./work-running-bars"
import type { WorkSidebarDragItem, WorkSidebarDropTarget, WorkSidebarRowVariant } from "@/lib/community/work/work-threads-sidebar-dnd"

export const DEFAULT_VISIBLE_THREADS = 5

type ThreadRowVariant = WorkSidebarRowVariant

export function computeVisibleThreads(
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

export const ThreadRow = memo(function ThreadRow({
  thread,
  active,
  unread = false,
  machine,
  showMachine,
  contextLabel,
  variant = "canonical",
  onSelect,
  onTogglePin,
  onToggleArchive,
  onDelete,
}: {
  thread: WorkThreadSummary
  active: boolean
  unread?: boolean
  machine?: MachineSummary
  showMachine?: boolean
  contextLabel?: string
  variant?: ThreadRowVariant
  onSelect: (id: string) => void
  onTogglePin: (thread: WorkThreadSummary) => void
  onToggleArchive: (thread: WorkThreadSummary) => void
  onDelete: (id: string) => void
}) {
  const isRunning = thread.status === "running"
  const isWaitingInput = thread.status === "waiting_input"
  const isFailed = thread.status === "failed"
  const isPinned = Boolean(thread.pinnedAt)
  const isArchived = Boolean(thread.archivedAt)
  const showUnreadDot = unread && !active && !isRunning && !isWaitingInput && !isArchived
  const trailingLabel = isWaitingInput
    ? "Input"
    : isRunning
      ? "now"
      : formatRelativeWorkTime(thread.lastMessageAt ?? thread.updatedAt)

  const rowTestId =
    variant === "working"
      ? `work-working-row-${thread.channelId}`
      : variant === "pinned"
        ? `work-pinned-row-${thread.channelId}`
        : `work-thread-row-${thread.channelId}`

  const dragItem = useMemo<WorkSidebarDragItem>(
    () => ({
      kind: "thread",
      channelId: thread.channelId,
      title: thread.title || "New thread",
      projectId: thread.projectId,
      sourceVariant: variant,
      pinned: isPinned,
      archived: isArchived,
    }),
    [isArchived, isPinned, thread.channelId, thread.projectId, thread.title, variant],
  )
  const resolveDropTarget = useCallback(
    (placement: "before" | "after"): WorkSidebarDropTarget => ({
      kind: "thread-row",
      channelId: thread.channelId,
      projectId: thread.projectId,
      placement,
    }),
    [thread.channelId, thread.projectId],
  )
  const canDragRow = !isArchived
  const rowDnd = useWorkSidebarSortableRow({
    item: dragItem,
    canDrag: canDragRow,
    resolveDropTarget: variant === "canonical" && !isArchived ? resolveDropTarget : undefined,
  })
  const contextMenu = useDndContextMenu({
    canOpen: true,
    canDrag: () => canDragRow,
    suppressOpen: rowDnd.suppressClick,
  })

  return (
    <ContextMenu actionsRef={contextMenu.actionsRef} onOpenChange={contextMenu.onOpenChange}>
      <ContextMenuTrigger
        {...contextMenu.triggerProps}
        render={
          <div
            ref={rowDnd.setNodeRef}
            data-dragging={rowDnd.isDragging ? "true" : undefined}
            onPointerDownCapture={rowDnd.resumeClick}
            onKeyDownCapture={rowDnd.resumeKeyDown}
            className={cn(
              "group/thread relative flex w-full items-center",
              rowDnd.isDragging && "opacity-40",
            )}
          />
        }
      >
        {rowDnd.dropLineSide && <DropLine side={rowDnd.dropLineSide} />}
        <CommunityNavigationLink
          href={workThreadHref(thread.channelId)}
          active={active}
          prefetchMode="intent"
          data-slot="work-thread-row"
          data-active={active ? "true" : undefined}
          data-pinned={isPinned ? "true" : undefined}
          data-archived={isArchived ? "true" : undefined}
          data-status={thread.status}
          data-testid={rowTestId}
          onActivate={() => {
            if (!rowDnd.suppressClick()) onSelect(thread.channelId)
          }}
          className={cn(
            "flex min-h-10 w-full items-center gap-2 rounded-md px-2 py-1 text-left transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-7.5",
            active
              ? "bg-sidebar-accent text-foreground"
              : "text-muted-foreground hover:bg-sidebar-accent/60 group-hover/thread:bg-sidebar-accent/60 hover:text-foreground group-hover/thread:text-foreground",
            isArchived && "opacity-75",
          )}
        >
          <span className="flex size-3.5 shrink-0 items-center justify-center">
            {isWaitingInput ? (
              <CircleHelp className="size-3.5 text-warning" aria-label="Needs input" />
            ) : isRunning ? (
              <WorkRunningBars size="sm" />
            ) : isFailed ? (
              <AlertCircle className="size-3.5 text-destructive" aria-label="Failed" />
            ) : (
              <ProviderLogo provider={thread.runtime} className="size-3.5 opacity-75" />
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div
              className={cn(
                "truncate text-xs leading-snug",
                active || showUnreadDot || isWaitingInput
                  ? "font-semibold text-foreground"
                  : "font-medium text-foreground/85",
              )}
            >
              {thread.title || "New thread"}
            </div>
            {contextLabel ? (
              <div className="mt-0.5 truncate font-mono text-xs leading-none text-muted-foreground/75">
                {contextLabel}
              </div>
            ) : showMachine && machine ? (
              <div className="mt-0.5 flex items-center gap-1 truncate font-mono text-xs leading-none text-muted-foreground/75">
                <WorkMachineLabel online={isPresenceOnline(machine.status)} label={machine.displayName} className="max-w-full" />
              </div>
            ) : null}
          </div>
          <span className="inline-flex shrink-0 items-center gap-1.5 transition-opacity group-hover/thread:opacity-0 group-focus-within/thread:opacity-0">
            {showUnreadDot && (
              <span
                data-testid={variant === "canonical" ? `work-thread-unread-${thread.channelId}` : undefined}
                aria-label="Unread completion"
                className="size-2 shrink-0 rounded-full bg-primary"
              />
            )}
            {isPinned && variant === "canonical" && (
              <Pin className="size-3 shrink-0 text-muted-foreground/70" aria-label="Pinned" />
            )}
            <span
              data-testid={isWaitingInput && variant === "canonical" ? `work-thread-waiting-badge-${thread.channelId}` : undefined}
              className={cn(
                "shrink-0 font-mono text-xs tabular-nums",
                isWaitingInput
                  ? "font-medium text-warning"
                  : isRunning
                    ? "text-(--status-online)"
                    : isFailed
                      ? "text-destructive/80"
                      : "text-muted-foreground/65",
              )}
            >
              {trailingLabel}
            </span>
          </span>
        </CommunityNavigationLink>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          tooltip={isArchived ? "Unarchive thread" : "Archive thread"}
          data-testid={variant === "canonical" ? `work-thread-archive-action-${thread.channelId}` : undefined}
          onClick={() => onToggleArchive(thread)}
          className="pointer-events-none absolute right-1.5 size-6 shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover/thread:pointer-events-auto group-hover/thread:opacity-100 group-focus-within/thread:pointer-events-auto group-focus-within/thread:opacity-100 sm:size-5"
        >
          {isArchived ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />}
        </IconButton>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-44">
        {!isArchived && (
          <ContextMenuItem onClick={() => onTogglePin(thread)}>
            {isPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
            <span>{isPinned ? "Unpin thread" : "Pin thread"}</span>
          </ContextMenuItem>
        )}
        <ContextMenuItem onClick={() => onToggleArchive(thread)}>
          {isArchived ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
          <span>{isArchived ? "Unarchive thread" : "Archive thread"}</span>
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onClick={() => onDelete(thread.channelId)}>
          <Trash2 className="size-4" /><span>Delete thread</span>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
})

export const ProjectGroup = memo(function ProjectGroup({
  project,
  threads,
  activeChannelId,
  unreadChannelIds,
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
  onTogglePinThread,
  onToggleArchiveThread,
  onDeleteThread,
}: {
  project: WorkProjectSummary
  threads: readonly WorkThreadSummary[]
  activeChannelId: string | null
  unreadChannelIds: ReadonlySet<string>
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
  onTogglePinThread: (thread: WorkThreadSummary) => void
  onToggleArchiveThread: (thread: WorkThreadSummary) => void
  onDeleteThread: (channelId: string) => void
}) {
  const waitingCount = useMemo(() => threads.filter((t) => t.status === "waiting_input").length, [threads])
  const runningCount = useMemo(() => threads.filter((t) => t.status === "running").length, [threads])
  const failedCount = useMemo(() => threads.filter((t) => t.status === "failed").length, [threads])
  const unreadCount = useMemo(
    () => threads.filter((t) => unreadChannelIds.has(t.channelId) && t.channelId !== activeChannelId).length,
    [activeChannelId, threads, unreadChannelIds],
  )
  const machineOnline = machine ? isPresenceOnline(machine.status) : true
  const { visible, hiddenCount } = useMemo(
    () => computeVisibleThreads(threads, activeChannelId, expandedCap || filtering),
    [activeChannelId, expandedCap, filtering, threads],
  )
  const projectDragItem = useMemo<WorkSidebarDragItem>(
    () => ({
      kind: "project",
      projectId: project.id,
      title: project.name,
    }),
    [project.id, project.name],
  )
  const resolveProjectDropTarget = useCallback(
    (placement: "before" | "after"): WorkSidebarDropTarget => ({
      kind: "project-row",
      projectId: project.id,
      placement,
    }),
    [project.id],
  )
  const projectZoneTarget = useMemo(
    () => ({ kind: "project-zone", projectId: project.id }) as const,
    [project.id],
  )
  const canDragProject = !filtering
  const projectRowDnd = useWorkSidebarSortableRow({
    item: projectDragItem,
    canDrag: canDragProject,
    resolveDropTarget: resolveProjectDropTarget,
  })
  const { connectDropZone: connectProjectZone, isOver: isProjectZoneOver } = useWorkSidebarDropZone({
    target: projectZoneTarget,
  })
  const projectContextMenu = useDndContextMenu({
    canOpen: true,
    canDrag: () => canDragProject,
    suppressOpen: projectRowDnd.suppressClick,
  })

  return (
    <div
      ref={connectProjectZone}
      data-slot="work-project-group"
      data-project-id={project.id}
      data-drop-zone={`project:${project.id}`}
      data-drop-over={isProjectZoneOver ? "true" : undefined}
      className={cn(
        "flex flex-col gap-0.5 rounded-md transition-colors",
        isProjectZoneOver && "bg-primary/5 ring-1 ring-primary/50",
      )}
    >
      <ContextMenu actionsRef={projectContextMenu.actionsRef} onOpenChange={projectContextMenu.onOpenChange}>
        <ContextMenuTrigger
          {...projectContextMenu.triggerProps}
          render={
            <div
              ref={projectRowDnd.setNodeRef}
              data-dragging={projectRowDnd.isDragging ? "true" : undefined}
              onPointerDownCapture={projectRowDnd.resumeClick}
              onKeyDownCapture={projectRowDnd.resumeKeyDown}
              className={cn("relative w-full", projectRowDnd.isDragging && "opacity-40")}
            />
          }
        >
          {projectRowDnd.dropLineSide && <DropLine side={projectRowDnd.dropLineSide} />}
          <div className="group flex min-h-9 min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-foreground sm:min-h-7.5">
            <button
              type="button"
              data-dnd-drag-activator=""
              aria-expanded={!collapsed}
              onClick={() => {
                if (!projectRowDnd.suppressClick()) onToggleCollapse(project.id)
              }}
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
                {waitingCount > 0 && collapsed && (
                  <span
                    data-testid={`work-project-waiting-${project.id}`}
                    className="inline-flex items-center gap-0.5 font-mono text-xs font-medium tabular-nums text-warning"
                    aria-label={`${waitingCount} waiting for input`}
                  >
                    <CircleHelp className="size-3 shrink-0" aria-hidden="true" />
                    <span>{waitingCount}</span>
                  </span>
                )}
                {runningCount > 0 && collapsed && (
                  <span className="inline-flex items-center gap-1 font-mono text-xs tabular-nums text-(--status-online)" aria-label={`${runningCount} running`}>
                    <WorkRunningBars size="sm" />
                    <span>{runningCount}</span>
                  </span>
                )}
                {waitingCount === 0 && runningCount === 0 && unreadCount > 0 && collapsed && (
                  <span className="size-2 shrink-0 rounded-full bg-primary" aria-label={`${unreadCount} unread`} />
                )}
                {waitingCount === 0 && runningCount === 0 && unreadCount === 0 && failedCount > 0 && collapsed && (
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
              unread={unreadChannelIds.has(t.channelId)}
              onSelect={onSelectThread}
              onTogglePin={onTogglePinThread}
              onToggleArchive={onToggleArchiveThread}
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
