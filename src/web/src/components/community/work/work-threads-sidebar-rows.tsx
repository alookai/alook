"use client"

import { memo, useCallback, useMemo, useRef, useState, type RefObject } from "react"
import {
  isPresenceOnline,
  WORK_THREAD_TITLE_MAX_LENGTH,
  type WorkProjectSummary,
  type WorkThreadSummary,
} from "@alook/shared"
import { PinOff } from "lucide-react"
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ChevronRight,
  CircleHelp,
  Pencil,
  Pin,
  Plus,
  Pointer,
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
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { isImeComposingKeyEvent } from "@/hooks/community/use-work-escape-stop"
import {
  useWorkSidebarDragBinding,
  useWorkSidebarDropBinding,
  useWorkSidebarRowShell,
} from "@/hooks/community/use-work-threads-dnd"
import { OpenInNewTabMenuItem } from "@/contexts/community/desktop-tabs"
import { workThreadHref } from "@/lib/community/navigation/community-route"
import { cn } from "@/lib/utils"
import { formatRelativeWorkTime, WorkMachineLabel, WorkRunningBars } from "./work-running-bars"
import { WORK_DRAFT_CHANNEL_ID } from "./work-draft-store"
import {
  workSidebarDragItemKey,
  type WorkSidebarDragItem,
  type WorkSidebarDropTarget,
  type WorkSidebarRowVariant,
} from "@/lib/community/work/work-threads-sidebar-dnd"

export {
  ArchivedDropZoneRow,
  ArchivedSectionHeaderRow,
  PinnedDropZoneRow,
  PinnedSectionHeaderRow,
  ProjectsSectionHeaderRow,
  ScratchSectionHeaderRow,
  WorkingSectionHeaderRow,
} from "./work-threads-sidebar-sections"

const PINNED_ZONE_TARGET = { kind: "pinned-zone" } as const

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
  secondaryActive?: boolean
  unread?: boolean
  machine?: MachineSummary
  showMachine?: boolean
  contextLabel?: string
  variant?: ThreadRowVariant
  section?: WorkThreadRowSection
  onSelect: (id: string) => void
  onRename: (channelId: string, title: string) => void
  onTogglePin: (thread: WorkThreadSummary) => void
  onToggleArchive: (thread: WorkThreadSummary) => void
  onDelete: (id: string) => void
}

function ThreadRowInner({
  thread,
  active,
  secondaryActive = false,
  unread = false,
  machine,
  showMachine,
  contextLabel,
  variant = "canonical",
  section,
  renaming,
  renameDraft,
  renameInputRef,
  onRenameDraftChange,
  onCommitRename,
  onBlurRename,
  onCancelRename,
  onActivate,
  onToggleArchive,
}: {
  thread: WorkThreadSummary
  active: boolean
  secondaryActive?: boolean
  unread?: boolean
  machine?: MachineSummary
  showMachine?: boolean
  contextLabel?: string
  variant?: ThreadRowVariant
  section?: WorkThreadRowSection
  renaming: boolean
  renameDraft: string
  renameInputRef: (node: HTMLInputElement | null) => void
  onRenameDraftChange: (value: string) => void
  onCommitRename: () => void
  onBlurRename: () => void
  onCancelRename: () => void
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

  if (renaming) {
    return (
      <div
        data-slot="work-thread-row"
        data-section={section}
        data-active={active ? "true" : undefined}
        data-testid={rowTestId}
        className="flex min-h-7.5 w-full items-center gap-2 rounded-md bg-sidebar-accent/50 px-2 py-0.5 sm:py-1"
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          <ProviderLogo provider={thread.runtime} className="size-3.5 opacity-75" />
        </span>
        <Input
          ref={renameInputRef}
          value={renameDraft}
          aria-label="Rename thread"
          data-testid={`work-thread-rename-input-${thread.channelId}`}
          maxLength={WORK_THREAD_TITLE_MAX_LENGTH}
          autoFocus
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onChange={(e) => onRenameDraftChange(e.target.value)}
          onBlur={onBlurRename}
          onKeyDown={(e) => {
            if (isImeComposingKeyEvent(e)) return
            if (e.key === "Enter") {
              e.preventDefault()
              e.stopPropagation()
              onCommitRename()
            } else if (e.key === "Escape") {
              e.preventDefault()
              e.stopPropagation()
              onCancelRename()
            }
          }}
          className="h-6.5 min-w-0 flex-1 border-0 bg-transparent px-0 text-xs font-medium text-foreground shadow-none focus-visible:ring-0 sm:h-7"
        />
      </div>
    )
  }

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
        data-active-secondary={active && secondaryActive ? "true" : undefined}
        data-pinned={isPinned ? "true" : undefined}
        data-archived={isArchived ? "true" : undefined}
        data-status={thread.status}
        data-testid={rowTestId}
        onActivate={onActivate}
        className={cn(
          "flex min-h-7.5 w-full items-center gap-2 rounded-md px-2 py-0.5 text-left transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:py-1",
          active && !secondaryActive
            ? "bg-sidebar-accent text-foreground"
            : active && secondaryActive
              ? "bg-sidebar-accent/30 text-foreground hover:bg-sidebar-accent/60 group-hover/thread:bg-sidebar-accent/60"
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
            <div className="mt-0.5 truncate font-mono text-xs leading-snug text-muted-foreground/75">
              {contextLabel}
            </div>
          ) : showMachine && machine ? (
            <div className="mt-0.5 flex items-center gap-1 truncate font-mono text-xs leading-snug text-muted-foreground/75">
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
        className="pointer-events-none absolute right-0.5 size-7 shrink-0 text-muted-foreground opacity-0 transition-opacity hover:text-foreground group-hover/thread:pointer-events-auto group-hover/thread:opacity-100 group-focus-within/thread:pointer-events-auto group-focus-within/thread:opacity-100 sm:right-1.5 sm:size-5"
      >
        {isArchived ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />}
      </IconButton>
    </>
  )
}

function ArchivedThreadRow({
  thread,
  active,
  secondaryActive = false,
  machine,
  showMachine,
  contextLabel,
  variant = "canonical",
  section = "archived",
  onSelect,
  onRename,
  onToggleArchive,
  onDelete,
}: ThreadRowProps) {
  const [menuActivated, setMenuActivated] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState("")
  const renameInputElRef = useRef<HTMLInputElement | null>(null)
  const ignoreInitialBlurRef = useRef(false)
  const activateMenu = menuActivated ? undefined : () => setMenuActivated(true)
  const handleActivate = useCallback(() => {
    onSelect(thread.channelId)
  }, [onSelect, thread.channelId])
  const bindRenameInput = useCallback((node: HTMLInputElement | null) => {
    renameInputElRef.current = node
    if (!node) return
    node.focus()
    node.select()
    queueMicrotask(() => {
      if (renameInputElRef.current === node && document.activeElement !== node) {
        node.focus()
        node.select()
      }
      ignoreInitialBlurRef.current = false
    })
  }, [])
  const startRename = useCallback(() => {
    ignoreInitialBlurRef.current = true
    setRenameDraft(thread.title || "")
    setRenaming(true)
  }, [thread.title])
  const commitRename = useCallback(() => {
    ignoreInitialBlurRef.current = false
    const nextTitle = renameDraft.trim()
    setRenaming(false)
    if (nextTitle && nextTitle !== thread.title) {
      onRename(thread.channelId, nextTitle)
    }
  }, [onRename, renameDraft, thread.channelId, thread.title])
  const handleBlurRename = useCallback(() => {
    if (ignoreInitialBlurRef.current) return
    commitRename()
  }, [commitRename])
  const cancelRename = useCallback(() => {
    ignoreInitialBlurRef.current = false
    setRenaming(false)
  }, [])

  return (
    <ContextMenu>
      <ContextMenuTrigger
        onPointerEnter={activateMenu}
        onFocusCapture={activateMenu}
        onContextMenuCapture={activateMenu}
        onPointerDownCapture={activateMenu}
        onTouchStartCapture={activateMenu}
        onKeyDownCapture={activateMenu}
        render={<div className="group/thread relative flex w-full items-center" />}
      >
        <ThreadRowInner
          thread={thread}
          active={active}
          secondaryActive={secondaryActive}
          machine={machine}
          showMachine={showMachine}
          contextLabel={contextLabel}
          variant={variant}
          section={section}
          renaming={renaming}
          renameDraft={renameDraft}
          renameInputRef={bindRenameInput}
          onRenameDraftChange={setRenameDraft}
          onCommitRename={commitRename}
          onBlurRename={handleBlurRename}
          onCancelRename={cancelRename}
          onActivate={handleActivate}
          onToggleArchive={onToggleArchive}
        />
      </ContextMenuTrigger>
      {menuActivated && (
        <ContextMenuContent finalFocus={(closeType) => renameInputElRef.current ?? (closeType === "keyboard")} className="w-44">
          <OpenInNewTabMenuItem href={workThreadHref(thread.channelId)} />
          <ContextMenuItem onClick={startRename}>
            <Pencil className="size-4" />
            <span>Rename</span>
          </ContextMenuItem>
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
  secondaryActive = false,
  unread = false,
  machine,
  showMachine,
  contextLabel,
  variant = "canonical",
  section,
  onSelect,
  onRename,
  onTogglePin,
  onToggleArchive,
  onDelete,
}: ThreadRowProps) {
  const isPinned = Boolean(thread.pinnedAt)
  const [menuActivated, setMenuActivated] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState("")
  const renameInputElRef = useRef<HTMLInputElement | null>(null)
  const ignoreInitialBlurRef = useRef(false)
  const activateMenu = menuActivated ? undefined : () => setMenuActivated(true)

  const bindRenameInput = useCallback((node: HTMLInputElement | null) => {
    renameInputElRef.current = node
    if (!node) return
    node.focus()
    node.select()
    queueMicrotask(() => {
      if (renameInputElRef.current === node && document.activeElement !== node) {
        node.focus()
        node.select()
      }
      ignoreInitialBlurRef.current = false
    })
  }, [])
  const startRename = useCallback(() => {
    ignoreInitialBlurRef.current = true
    setRenameDraft(thread.title || "")
    setRenaming(true)
  }, [thread.title])
  const commitRename = useCallback(() => {
    ignoreInitialBlurRef.current = false
    const nextTitle = renameDraft.trim()
    setRenaming(false)
    if (nextTitle && nextTitle !== thread.title) {
      onRename(thread.channelId, nextTitle)
    }
  }, [onRename, renameDraft, thread.channelId, thread.title])
  const handleBlurRename = useCallback(() => {
    if (ignoreInitialBlurRef.current) return
    commitRename()
  }, [commitRename])
  const cancelRename = useCallback(() => {
    ignoreInitialBlurRef.current = false
    setRenaming(false)
  }, [])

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
    canDrag: () => !renaming,
    suppressOpen: suppressClick,
  })

  const handleActivate = useCallback(() => {
    if (!suppressClick()) onSelect(thread.channelId)
  }, [onSelect, suppressClick, thread.channelId])

  return (
    <>
      {!renaming && (
        <WorkSidebarDragBinding
          item={dragItem}
          elementRef={elementRef}
          pressAllowsDragRef={pressAllowsDragRef}
          dragConnectRef={dragConnectRef}
        />
      )}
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
          onTouchStartCapture={activateMenu}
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
            secondaryActive={secondaryActive}
            unread={unread}
            machine={machine}
            showMachine={showMachine}
            contextLabel={contextLabel}
            variant={variant}
            section={section}
            renaming={renaming}
            renameDraft={renameDraft}
            renameInputRef={bindRenameInput}
            onRenameDraftChange={setRenameDraft}
            onCommitRename={commitRename}
            onBlurRename={handleBlurRename}
            onCancelRename={cancelRename}
            onActivate={handleActivate}
            onToggleArchive={onToggleArchive}
          />
        </ContextMenuTrigger>
        {menuActivated && (
          <ContextMenuContent finalFocus={(closeType) => renameInputElRef.current ?? (closeType === "keyboard")} className="w-44">
            <OpenInNewTabMenuItem href={workThreadHref(thread.channelId)} />
            <ContextMenuItem onClick={startRename}>
              <Pencil className="size-4" />
              <span>Rename</span>
            </ContextMenuItem>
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

export const DraftThreadRow = memo(function DraftThreadRow({
  section,
  projectId,
  onSelect,
}: {
  section: "project" | "scratch"
  projectId?: string
  onSelect: (id: string) => void
}) {
  const handleActivate = useCallback(() => {
    onSelect(WORK_DRAFT_CHANNEL_ID)
  }, [onSelect])

  return (
    <CommunityNavigationLink
      href={workThreadHref(WORK_DRAFT_CHANNEL_ID)}
      active
      prefetchMode="intent"
      data-slot="work-thread-row"
      data-section={section}
      data-project-id={section === "project" ? projectId : undefined}
      data-active="true"
      data-draft="true"
      data-testid="work-draft-sidebar-row"
      onActivate={handleActivate}
      className="flex min-h-7.5 w-full items-center gap-2 rounded-md bg-sidebar-accent px-2 py-0.5 text-left text-foreground transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:py-1"
    >
      <span className="flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
        <Pointer className="size-3.5" aria-hidden="true" />
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs leading-snug font-semibold text-foreground">
          New thread
        </div>
      </div>
    </CommunityNavigationLink>
  )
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
          onTouchStartCapture={activateMenu}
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
          <div className="group flex min-h-7.5 min-w-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-foreground">
            <button
              type="button"
              data-dnd-drag-activator=""
              aria-expanded={!collapsed}
              onClick={() => {
                if (!suppressClick()) onToggleCollapse(project.id)
              }}
              className="flex min-h-7.5 min-w-0 flex-1 items-center gap-2 py-0.5 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:py-1"
            >
              <ChevronRight
                className={cn(
                  "size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-180 ease-continuity motion-reduce:transition-none",
                  !collapsed && "rotate-90",
                )}
              />
              <span className="min-w-0 truncate font-semibold text-foreground/90">{project.name}</span>
            </button>
            {machine && (multiMachine || !machineOnline) && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="inline-flex shrink-0 items-center" aria-label={`${machine.displayName} (${machineOnline ? "online" : "offline"})`} />
                  }
                >
                  <WorkMachineLabel
                    online={machineOnline}
                    label={machine.displayName}
                    dotOnly
                    className="shrink-0"
                  />
                </TooltipTrigger>
                <TooltipContent>{machine.displayName} · {machineOnline ? "Online" : "Offline"}</TooltipContent>
              </Tooltip>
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
                className="-mr-1 hidden size-7 shrink-0 text-muted-foreground group-focus-within:inline-flex group-hover:inline-flex hover:text-foreground sm:-mr-0.75 sm:size-5"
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
              <span>Remove folder</span>
            </ContextMenuItem>
          </ContextMenuContent>
        )}
      </ContextMenu>
    </>
  )
})
