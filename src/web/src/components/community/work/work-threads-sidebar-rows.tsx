"use client"

import { memo, useCallback, useMemo, useState, type RefObject } from "react"
import { isPresenceOnline, type WorkProjectSummary, type WorkThreadSummary } from "@alook/shared"
import { FolderPlus, PinOff } from "lucide-react"
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ChevronRight,
  CircleHelp,
  Pin,
  Plus,
  Trash2,
} from "@/components/icons/lucide"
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
  useWorkSidebarDragBinding,
  useWorkSidebarDropBinding,
  useWorkSidebarDropZone,
  useWorkSidebarRowShell,
} from "@/hooks/community/use-work-threads-dnd"
import { workThreadHref } from "@/lib/community/navigation/community-route"
import { cn } from "@/lib/utils"
import { formatRelativeWorkTime, WorkMachineLabel, WorkRunningBars } from "./work-running-bars"
import {
  workSidebarDragItemKey,
  type WorkSidebarDragItem,
  type WorkSidebarDropTarget,
  type WorkSidebarRowVariant,
} from "@/lib/community/work/work-threads-sidebar-dnd"

const PINNED_ZONE_TARGET = { kind: "pinned-zone" } as const
const SCRATCH_ZONE_TARGET = { kind: "scratch-zone" } as const
const ARCHIVED_ZONE_TARGET = { kind: "archived-zone" } as const

type WorkThreadRowSection = "working" | "pinned" | "project" | "scratch" | "archived"

type ThreadRowVariant = WorkSidebarRowVariant

function WorkSidebarDragBinding({
  item,
  elementRef,
  pressAllowsDragRef,
  dragConnectRef,
}: {
  item: WorkSidebarDragItem
  elementRef: RefObject<HTMLElement | null>
  pressAllowsDragRef: RefObject<boolean>
  dragConnectRef: RefObject<((node: HTMLElement | null) => void) | null>
}) {
  useWorkSidebarDragBinding({ item, elementRef, pressAllowsDragRef, dragConnectRef })
  return null
}

function WorkSidebarDropBinding({
  elementRef,
  dropConnectRef,
  resolveTarget,
  needsPlacement = true,
}: {
  elementRef: RefObject<HTMLElement | null>
  dropConnectRef: RefObject<((node: HTMLElement | null) => void) | null>
  resolveTarget: (placement: "before" | "after") => WorkSidebarDropTarget
  needsPlacement?: boolean
}) {
  useWorkSidebarDropBinding({ elementRef, dropConnectRef, resolveTarget, needsPlacement })
  return null
}

type ThreadRowProps = {
  thread: WorkThreadSummary
  active: boolean
  unread?: boolean
  machine?: MachineSummary
  showMachine?: boolean
  contextLabel?: string
  variant?: ThreadRowVariant
  section?: WorkThreadRowSection
  onSelect: (id: string) => void
  onTogglePin: (thread: WorkThreadSummary) => void
  onToggleArchive: (thread: WorkThreadSummary) => void
  onDelete: (id: string) => void
}

function ThreadRowInner({
  thread,
  active,
  unread = false,
  machine,
  showMachine,
  contextLabel,
  variant = "canonical",
  section,
  onActivate,
  onToggleArchive,
}: {
  thread: WorkThreadSummary
  active: boolean
  unread?: boolean
  machine?: MachineSummary
  showMachine?: boolean
  contextLabel?: string
  variant?: ThreadRowVariant
  section?: WorkThreadRowSection
  onActivate: () => void
  onToggleArchive: (thread: WorkThreadSummary) => void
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

  return (
    <>
      <CommunityNavigationLink
        href={workThreadHref(thread.channelId)}
        active={active}
        prefetchMode="intent"
        data-slot="work-thread-row"
        data-section={section}
        data-project-id={section === "project" ? (thread.projectId ?? undefined) : undefined}
        data-active={active ? "true" : undefined}
        data-pinned={isPinned ? "true" : undefined}
        data-archived={isArchived ? "true" : undefined}
        data-status={thread.status}
        data-testid={rowTestId}
        onActivate={onActivate}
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
    </>
  )
}

function ArchivedThreadRow({
  thread,
  active,
  machine,
  showMachine,
  contextLabel,
  variant = "canonical",
  section = "archived",
  onSelect,
  onToggleArchive,
  onDelete,
}: ThreadRowProps) {
  const [menuActivated, setMenuActivated] = useState(false)
  const activateMenu = menuActivated ? undefined : () => setMenuActivated(true)
  const handleActivate = useCallback(() => {
    onSelect(thread.channelId)
  }, [onSelect, thread.channelId])

  return (
    <ContextMenu>
      <ContextMenuTrigger
        onPointerEnter={activateMenu}
        onFocusCapture={activateMenu}
        onContextMenuCapture={activateMenu}
        onPointerDownCapture={activateMenu}
        onKeyDownCapture={activateMenu}
        render={<div className="group/thread relative flex w-full items-center" />}
      >
        <ThreadRowInner
          thread={thread}
          active={active}
          machine={machine}
          showMachine={showMachine}
          contextLabel={contextLabel}
          variant={variant}
          section={section}
          onActivate={handleActivate}
          onToggleArchive={onToggleArchive}
        />
      </ContextMenuTrigger>
      {menuActivated && (
        <ContextMenuContent className="w-44">
          <ContextMenuItem onClick={() => onToggleArchive(thread)}>
            <ArchiveRestore className="size-4" />
            <span>Unarchive thread</span>
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem variant="destructive" onClick={() => onDelete(thread.channelId)}>
            <Trash2 className="size-4" />
            <span>Delete thread</span>
          </ContextMenuItem>
        </ContextMenuContent>
      )}
    </ContextMenu>
  )
}

function ActiveThreadRow({
  thread,
  active,
  unread = false,
  machine,
  showMachine,
  contextLabel,
  variant = "canonical",
  section,
  onSelect,
  onTogglePin,
  onToggleArchive,
  onDelete,
}: ThreadRowProps) {
  const isPinned = Boolean(thread.pinnedAt)
  const [menuActivated, setMenuActivated] = useState(false)
  const activateMenu = menuActivated ? undefined : () => setMenuActivated(true)

  const dragItem = useMemo<WorkSidebarDragItem>(
    () => ({
      kind: "thread",
      channelId: thread.channelId,
      title: thread.title || "New thread",
      projectId: thread.projectId,
      sourceVariant: variant,
      pinned: isPinned,
      archived: false,
    }),
    [isPinned, thread.channelId, thread.projectId, thread.title, variant],
  )
  const dragItemKey = workSidebarDragItemKey(dragItem)
  const resolveCanonicalDropTarget = useCallback(
    (placement: "before" | "after"): WorkSidebarDropTarget => ({
      kind: "thread-row",
      channelId: thread.channelId,
      projectId: thread.projectId,
      placement,
    }),
    [thread.channelId, thread.projectId],
  )
  const resolvePinnedDropTarget = useCallback((): WorkSidebarDropTarget => PINNED_ZONE_TARGET, [])

  const {
    elementRef,
    pressAllowsDragRef,
    dragConnectRef,
    dropConnectRef,
    setNodeRef,
    isDragging,
    dropLineSide,
    suppressClick,
    resumeClick,
    resumeKeyDown,
  } = useWorkSidebarRowShell({
    dragItemKey,
    feedbackTargetKey: variant === "canonical" ? `thread-row:${thread.channelId}` : undefined,
  })
  const contextMenu = useDndContextMenu({
    canOpen: true,
    canDrag: () => true,
    suppressOpen: suppressClick,
  })

  const handleActivate = useCallback(() => {
    if (!suppressClick()) onSelect(thread.channelId)
  }, [onSelect, suppressClick, thread.channelId])

  return (
    <>
      <WorkSidebarDragBinding
        item={dragItem}
        elementRef={elementRef}
        pressAllowsDragRef={pressAllowsDragRef}
        dragConnectRef={dragConnectRef}
      />
      {variant === "canonical" ? (
        <WorkSidebarDropBinding
          elementRef={elementRef}
          dropConnectRef={dropConnectRef}
          resolveTarget={resolveCanonicalDropTarget}
          needsPlacement
        />
      ) : variant === "pinned" ? (
        <WorkSidebarDropBinding
          elementRef={elementRef}
          dropConnectRef={dropConnectRef}
          resolveTarget={resolvePinnedDropTarget}
          needsPlacement={false}
        />
      ) : null}
      <ContextMenu actionsRef={contextMenu.actionsRef} onOpenChange={contextMenu.onOpenChange}>
        <ContextMenuTrigger
          {...contextMenu.triggerProps}
          onPointerEnter={activateMenu}
          onFocusCapture={activateMenu}
          onContextMenuCapture={activateMenu}
          onPointerDownCapture={activateMenu}
          onKeyDownCapture={activateMenu}
          render={
            <div
              ref={setNodeRef}
              data-dragging={isDragging ? "true" : undefined}
              onPointerDownCapture={resumeClick}
              onKeyDownCapture={resumeKeyDown}
              className={cn(
                "group/thread relative flex w-full items-center",
                isDragging && "opacity-40",
              )}
            />
          }
        >
          {dropLineSide && <DropLine side={dropLineSide} />}
          <ThreadRowInner
            thread={thread}
            active={active}
            unread={unread}
            machine={machine}
            showMachine={showMachine}
            contextLabel={contextLabel}
            variant={variant}
            section={section}
            onActivate={handleActivate}
            onToggleArchive={onToggleArchive}
          />
        </ContextMenuTrigger>
        {menuActivated && (
          <ContextMenuContent className="w-44">
            <ContextMenuItem onClick={() => onTogglePin(thread)}>
              {isPinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
              <span>{isPinned ? "Unpin thread" : "Pin thread"}</span>
            </ContextMenuItem>
            <ContextMenuItem onClick={() => onToggleArchive(thread)}>
              <Archive className="size-4" />
              <span>Archive thread</span>
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem variant="destructive" onClick={() => onDelete(thread.channelId)}>
              <Trash2 className="size-4" />
              <span>Delete thread</span>
            </ContextMenuItem>
          </ContextMenuContent>
        )}
      </ContextMenu>
    </>
  )
}

export const ThreadRow = memo(function ThreadRow(props: ThreadRowProps) {
  if (props.thread.archivedAt) {
    return <ArchivedThreadRow {...props} />
  }
  return <ActiveThreadRow {...props} />
})

export const ProjectHeaderRow = memo(function ProjectHeaderRow({
  project,
  collapsed,
  threadCount,
  waitingCount,
  runningCount,
  unreadCount,
  failedCount,
  machine,
  multiMachine,
  filtering,
  createDisabled,
  onToggleCollapse,
  onNewThread,
  onDeleteProject,
}: {
  project: WorkProjectSummary
  collapsed: boolean
  threadCount: number
  waitingCount: number
  runningCount: number
  unreadCount: number
  failedCount: number
  machine?: MachineSummary
  multiMachine: boolean
  filtering: boolean
  createDisabled: boolean
  onToggleCollapse: (projectId: string) => void
  onNewThread: (project: WorkProjectSummary) => void
  onDeleteProject: (projectId: string) => void
}) {
  const [menuActivated, setMenuActivated] = useState(false)
  const activateMenu = menuActivated ? undefined : () => setMenuActivated(true)
  const machineOnline = machine ? isPresenceOnline(machine.status) : true
  const projectDragItem = useMemo<WorkSidebarDragItem>(
    () => ({
      kind: "project",
      projectId: project.id,
      title: project.name,
    }),
    [project.id, project.name],
  )
  const dragItemKey = workSidebarDragItemKey(projectDragItem)
  const resolveProjectDropTarget = useCallback(
    (placement: "before" | "after"): WorkSidebarDropTarget => ({
      kind: "project-row",
      projectId: project.id,
      placement,
    }),
    [project.id],
  )
  const canDragProject = !filtering
  const {
    elementRef,
    pressAllowsDragRef,
    dragConnectRef,
    dropConnectRef,
    setNodeRef,
    isDragging,
    dropLineSide,
    isZoneOver,
    suppressClick,
    resumeClick,
    resumeKeyDown,
  } = useWorkSidebarRowShell({
    dragItemKey,
    feedbackTargetKey: `project-row:${project.id}`,
    zoneTargetKey: `zone:project:${project.id}`,
  })
  const projectContextMenu = useDndContextMenu({
    canOpen: true,
    canDrag: () => canDragProject,
    suppressOpen: suppressClick,
  })

  return (
    <>
      {canDragProject && (
        <WorkSidebarDragBinding
          item={projectDragItem}
          elementRef={elementRef}
          pressAllowsDragRef={pressAllowsDragRef}
          dragConnectRef={dragConnectRef}
        />
      )}
      <WorkSidebarDropBinding
        elementRef={elementRef}
        dropConnectRef={dropConnectRef}
        resolveTarget={resolveProjectDropTarget}
        needsPlacement={!filtering}
      />
      <ContextMenu actionsRef={projectContextMenu.actionsRef} onOpenChange={projectContextMenu.onOpenChange}>
        <ContextMenuTrigger
          {...projectContextMenu.triggerProps}
          onPointerEnter={activateMenu}
          onFocusCapture={activateMenu}
          onContextMenuCapture={activateMenu}
          onPointerDownCapture={activateMenu}
          onKeyDownCapture={activateMenu}
          render={
            <div
              ref={setNodeRef}
              data-slot="work-project-group"
              data-testid={`work-project-row-${project.id}`}
              data-project-id={project.id}
              data-drop-zone={`project:${project.id}`}
              data-drop-over={isZoneOver ? "true" : undefined}
              data-dragging={isDragging ? "true" : undefined}
              onPointerDownCapture={resumeClick}
              onKeyDownCapture={resumeKeyDown}
              className={cn(
                "relative w-full rounded-md transition-colors",
                isDragging && "opacity-40",
                isZoneOver && "bg-primary/5 ring-1 ring-primary/50",
              )}
            />
          }
        >
          {dropLineSide && <DropLine side={dropLineSide} />}
          <div className="group flex min-h-9 min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-foreground sm:min-h-7.5">
            <button
              type="button"
              data-dnd-drag-activator=""
              aria-expanded={!collapsed}
              onClick={() => {
                if (!suppressClick()) onToggleCollapse(project.id)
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
                {threadCount > 0 && (
                  <span className="font-mono text-xs tabular-nums text-muted-foreground/65">{threadCount}</span>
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
        {menuActivated && (
          <ContextMenuContent className="w-44">
            <ContextMenuItem onClick={() => onNewThread(project)}>
              <Plus className="size-4" />
              <span>New thread</span>
            </ContextMenuItem>
            <ContextMenuItem variant="destructive" onClick={() => onDeleteProject(project.id)}>
              <Trash2 className="size-4" />
              <span>Remove project</span>
            </ContextMenuItem>
          </ContextMenuContent>
        )}
      </ContextMenu>
    </>
  )
})

export const WorkingSectionHeaderRow = memo(function WorkingSectionHeaderRow({
  count,
  waitingCount,
}: {
  count: number
  waitingCount: number
}) {
  return (
    <div
      data-testid="work-working-shelf"
      data-slot="dm-sidebar-contacts-header"
      className="flex items-center justify-between px-2 pt-0.5 pb-1.5 text-xs font-semibold text-muted-foreground/80 select-none"
    >
      <span>Working</span>
      <span className="inline-flex items-center gap-1.5 font-mono text-xs tabular-nums">
        {waitingCount > 0 && (
          <span
            data-testid="work-working-shelf-waiting-count"
            className="inline-flex items-center gap-0.5 text-warning"
            aria-label={`${waitingCount} waiting for input`}
          >
            <CircleHelp className="size-3" aria-hidden="true" />
            <span>{waitingCount}</span>
          </span>
        )}
        <span className="text-muted-foreground/65">{count}</span>
      </span>
    </div>
  )
})

export const ProjectsSectionHeaderRow = memo(function ProjectsSectionHeaderRow({
  hasTopGap,
  onOpenAddProject,
}: {
  hasTopGap: boolean
  onOpenAddProject: () => void
}) {
  return (
    <div className={cn("pb-0.5", hasTopGap && "pt-3")}>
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
    </div>
  )
})

export const PinnedSectionHeaderRow = memo(function PinnedSectionHeaderRow({
  count,
  hasTopGap,
}: {
  count: number
  hasTopGap: boolean
}) {
  const { connectDropZone, isOver } = useWorkSidebarDropZone({ target: PINNED_ZONE_TARGET })
  return (
    <div className={cn("pb-0.5", hasTopGap && "pt-3")}>
      <div
        ref={connectDropZone}
        data-testid="work-pinned-section"
        data-drop-zone="pinned"
        data-drop-over={isOver ? "true" : undefined}
        data-slot="dm-sidebar-contacts-header"
        className={cn(
          "flex items-center justify-between rounded-md px-2 pt-0.5 pb-1 text-xs font-semibold text-muted-foreground/80 transition-colors select-none",
          isOver && "bg-primary/5 ring-1 ring-primary/50",
        )}
      >
        <span>Pinned</span>
        <span className="font-mono text-xs tabular-nums text-muted-foreground/65">{count}</span>
      </div>
    </div>
  )
})

export const PinnedDropZoneRow = memo(function PinnedDropZoneRow({ hasTopGap }: { hasTopGap: boolean }) {
  const { connectDropZone, isOver } = useWorkSidebarDropZone({ target: PINNED_ZONE_TARGET })
  return (
    <div className={cn("pb-0.5", hasTopGap && "pt-3")}>
      <div
        ref={connectDropZone}
        data-testid="work-pinned-drop-zone"
        data-drop-zone="pinned"
        data-drop-over={isOver ? "true" : undefined}
        className={cn(
          "flex min-h-8 items-center gap-1.5 rounded-md border border-dashed px-2 py-1 text-xs transition-colors",
          isOver
            ? "border-primary bg-primary/10 text-foreground ring-1 ring-primary/50"
            : "border-border/80 bg-muted/20 text-muted-foreground",
        )}
      >
        <Pin className="size-3.5 shrink-0" aria-hidden="true" />
        <span>Drop to pin</span>
      </div>
    </div>
  )
})

export const ScratchSectionHeaderRow = memo(function ScratchSectionHeaderRow({
  hasTopGap,
  hasDefaultMachine,
  createDisabled,
  onNewThread,
}: {
  hasTopGap: boolean
  hasDefaultMachine: boolean
  createDisabled: boolean
  onNewThread: () => void
}) {
  const { connectDropZone, isOver } = useWorkSidebarDropZone({ target: SCRATCH_ZONE_TARGET })
  return (
    <div className={cn("pb-0.5", hasTopGap && "pt-3")}>
      <div
        ref={connectDropZone}
        data-testid="work-scratch-section"
        data-drop-zone="scratch"
        data-drop-over={isOver ? "true" : undefined}
        data-slot="dm-sidebar-contacts-header"
        className={cn(
          "flex items-center justify-between rounded-md px-2 pt-0.5 pb-1 text-xs font-semibold text-muted-foreground/80 transition-colors select-none",
          isOver && "bg-primary/5 ring-1 ring-primary/50",
        )}
      >
        <span>Scratch</span>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="work-new-scratch-button"
          tooltip={hasDefaultMachine ? "New scratch thread" : "Connect a machine first"}
          tooltipWhenDisabled
          disabled={createDisabled || !hasDefaultMachine}
          className="-mr-1 size-6 rounded-md text-muted-foreground hover:text-foreground"
          onClick={onNewThread}
        >
          <Plus className="size-3.5" />
        </IconButton>
      </div>
    </div>
  )
})

export const ArchivedSectionHeaderRow = memo(function ArchivedSectionHeaderRow({
  count,
  open,
  hasTopGap,
  onToggleOpen,
}: {
  count: number
  open: boolean
  hasTopGap: boolean
  onToggleOpen: () => void
}) {
  const { connectDropZone, isOver } = useWorkSidebarDropZone({ target: ARCHIVED_ZONE_TARGET })
  return (
    <div className={cn("pb-0.5", hasTopGap && "pt-3")}>
      <div
        ref={connectDropZone}
        data-testid="work-archived-section"
        data-drop-zone="archived"
        data-drop-over={isOver ? "true" : undefined}
        className={cn(
          "rounded-md transition-colors",
          isOver && "bg-primary/5 ring-1 ring-primary/50",
        )}
      >
        <button
          type="button"
          aria-expanded={open}
          data-testid="work-archived-toggle"
          onClick={onToggleOpen}
          className="flex min-h-8 w-full items-center justify-between rounded-md px-2 py-1 text-left text-xs font-semibold text-muted-foreground/80 transition-colors hover:bg-sidebar-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-7"
        >
          <span className="inline-flex items-center gap-1.5">
            <ChevronRight
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-150",
                open && "rotate-90",
              )}
            />
            <span>Archived</span>
          </span>
          <span className="font-mono text-xs tabular-nums text-muted-foreground/65">{count}</span>
        </button>
      </div>
    </div>
  )
})

export const ArchivedDropZoneRow = memo(function ArchivedDropZoneRow({ hasTopGap }: { hasTopGap: boolean }) {
  const { connectDropZone, isOver } = useWorkSidebarDropZone({ target: ARCHIVED_ZONE_TARGET })
  return (
    <div className={cn("pb-0.5", hasTopGap && "pt-3")}>
      <div
        ref={connectDropZone}
        data-testid="work-archived-drop-zone"
        data-drop-zone="archived"
        data-drop-over={isOver ? "true" : undefined}
        className={cn(
          "flex min-h-8 items-center gap-1.5 rounded-md border border-dashed px-2 py-1 text-xs transition-colors",
          isOver
            ? "border-primary bg-primary/10 text-foreground ring-1 ring-primary/50"
            : "border-border/80 bg-muted/20 text-muted-foreground",
        )}
      >
        <Archive className="size-3.5 shrink-0" aria-hidden="true" />
        <span>Drop to archive</span>
      </div>
    </div>
  )
})
