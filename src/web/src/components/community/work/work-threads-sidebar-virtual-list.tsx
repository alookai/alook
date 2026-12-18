"use client"

import { useCallback, useMemo, type RefObject } from "react"
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual"
import type { WorkProjectSummary, WorkThreadSummary } from "@alook/shared"
import { FolderPlus } from "lucide-react"
import { Plus } from "@/components/icons/lucide"
import type { useMachines } from "@/hooks/community/use-machines"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  measureCommunityVirtualizerElementFromResizeObserver,
  observeCommunityVirtualizerRect,
  useDeferredVirtualizerScrollElement,
  useVirtualizerOrderMeasure,
} from "@/hooks/community/virtualizer-react-options"
import { useWorkSidebarDragZoneVisibility } from "@/hooks/community/use-work-threads-dnd"
import { useIsMobile } from "@/hooks/use-mobile"
import { useTransientRevealScope } from "@/hooks/use-surface-continuity-motion"
import {
  buildWorkSidebarFlatItems,
  estimateWorkSidebarItemSize,
  type WorkSidebarFlatItem,
} from "@/lib/community/work/work-threads-sidebar-dnd"
import { cn } from "@/lib/utils"
import {
  ArchivedDropZoneRow,
  ArchivedSectionHeaderRow,
  DraftThreadRow,
  PinnedDropZoneRow,
  PinnedSectionHeaderRow,
  ProjectHeaderRow,
  ProjectsSectionHeaderRow,
  ScratchSectionHeaderRow,
  ThreadRow,
  WorkingSectionHeaderRow,
} from "./work-threads-sidebar-rows"

export type WorkThreadsSidebarVirtualListProps = {
  scrollViewportRef: RefObject<HTMLDivElement | null>
  workingThreads: readonly WorkThreadSummary[]
  workingWaitingCount: number
  pinnedThreads: readonly WorkThreadSummary[]
  orderedProjects: readonly WorkProjectSummary[]
  threadsByProject: ReadonlyMap<string, WorkThreadSummary[]>
  scratchThreadsCount: number
  visibleScratch: { visible: WorkThreadSummary[]; hiddenCount: number }
  archivedThreads: readonly WorkThreadSummary[]
  projectsCount: number
  activeChannelId: string | null
  activeDraftProjectId?: string | null
  activeDraftInScratch?: boolean
  unreadChannelIds: ReadonlySet<string>
  machineMap: ReadonlyMap<string, ReturnType<typeof useMachines>["machines"][number]>
  hasDefaultMachine: boolean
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
  onNewScratchThread: () => void
  onDeleteProject: (projectId: string) => void
  onSelectThread: (channelId: string) => void
  onRenameThread: (channelId: string, title: string) => void
  onTogglePinThread: (thread: WorkThreadSummary) => void
  onToggleArchiveThread: (thread: WorkThreadSummary) => void
  onDeleteThread: (channelId: string) => void
}

export function WorkThreadsSidebarVirtualList(props: WorkThreadsSidebarVirtualListProps) {
  const { isProjectCollapsed, onToggleCollapse } = props
  const isMobile = useIsMobile()
  const { isDraggingActiveThread, isDraggingUnpinnedActiveThread, activeDragFlatKey } =
    useWorkSidebarDragZoneVisibility()
  const {
    revealingKey: revealingProjectId,
    triggerReveal: triggerProjectReveal,
    clearReveal: clearProjectReveal,
  } = useTransientRevealScope({
    scrollElementRef: props.scrollViewportRef,
    windowMs: 280,
  })
  const handleToggleCollapse = useCallback(
    (projectId: string) => {
      if (isProjectCollapsed(projectId)) {
        triggerProjectReveal(projectId)
      } else {
        clearProjectReveal(projectId)
      }
      onToggleCollapse(projectId)
    },
    [clearProjectReveal, isProjectCollapsed, onToggleCollapse, triggerProjectReveal],
  )

  const flatItems = useMemo<WorkSidebarFlatItem[]>(
    () =>
      buildWorkSidebarFlatItems({
        workingThreads: props.workingThreads,
        workingWaitingCount: props.workingWaitingCount,
        pinnedThreads: props.pinnedThreads,
        orderedProjects: props.orderedProjects,
        threadsByProject: props.threadsByProject,
        scratchThreadsCount: props.scratchThreadsCount,
        visibleScratch: props.visibleScratch,
        archivedThreads: props.archivedThreads,
        projectsCount: props.projectsCount,
        activeChannelId: props.activeChannelId,
        activeDraftProjectId: props.activeDraftProjectId ?? null,
        activeDraftInScratch: props.activeDraftInScratch ?? false,
        unreadChannelIds: props.unreadChannelIds,
        filtering: props.filtering,
        scratchExpanded: props.scratchExpanded,
        showArchivedOpen: props.showArchivedOpen,
        expandedCaps: props.expandedCaps,
        isProjectCollapsed: props.isProjectCollapsed,
        isDraggingActiveThread,
        isDraggingUnpinnedActiveThread,
      }),
    [
      props.activeChannelId,
      props.activeDraftInScratch,
      props.activeDraftProjectId,
      props.archivedThreads,
      props.expandedCaps,
      props.filtering,
      isDraggingActiveThread,
      isDraggingUnpinnedActiveThread,
      props.isProjectCollapsed,
      props.orderedProjects,
      props.pinnedThreads,
      props.projectsCount,
      props.scratchExpanded,
      props.scratchThreadsCount,
      props.showArchivedOpen,
      props.threadsByProject,
      props.unreadChannelIds,
      props.visibleScratch,
      props.workingThreads,
      props.workingWaitingCount,
    ],
  )

  const getItemKey = useCallback((index: number) => flatItems[index]?.key ?? index, [flatItems])
  const estimateSize = useCallback(
    (index: number) => {
      const item = flatItems[index]
      return item ? estimateWorkSidebarItemSize(item, props.multiMachine, isMobile) : 32
    },
    [flatItems, isMobile, props.multiMachine],
  )
  const orderKey = useMemo(
    () => `${isMobile ? "m" : "d"}:${flatItems.map((item) => item.key).join(",")}`,
    [flatItems, isMobile],
  )
  const draggedIndex = useMemo(
    () => (activeDragFlatKey ? flatItems.findIndex((item) => item.key === activeDragFlatKey) : -1),
    [activeDragFlatKey, flatItems],
  )
  const rangeExtractor = useCallback(
    (range: Range) => {
      const base = defaultRangeExtractor(range)
      if (draggedIndex < 0 || draggedIndex >= range.count || base.includes(draggedIndex)) return base
      return [...base, draggedIndex].sort((a, b) => a - b)
    },
    [draggedIndex],
  )

  const getScrollElement = useDeferredVirtualizerScrollElement(props.scrollViewportRef)

  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const virtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    enabled: flatItems.length > 0,
    count: flatItems.length,
    getScrollElement,
    getItemKey,
    estimateSize,
    rangeExtractor,
    overscan: isMobile ? 2 : 6,
    initialRect: { width: 240, height: 600 },
    measureElement: measureCommunityVirtualizerElementFromResizeObserver,
    observeElementRect: observeCommunityVirtualizerRect,
  })
  useVirtualizerOrderMeasure(virtualizer, orderKey)
  const virtualItems = virtualizer.getVirtualItems()

  const primaryActiveSection = useMemo<"working" | "pinned" | "canonical">(() => {
    if (!props.activeChannelId) return "canonical"
    if (props.workingThreads.some((t) => t.channelId === props.activeChannelId)) return "working"
    if (props.pinnedThreads.some((t) => t.channelId === props.activeChannelId)) return "pinned"
    return "canonical"
  }, [props.activeChannelId, props.pinnedThreads, props.workingThreads])

  const revealingHeaderIndex = useMemo(() => {
    if (!revealingProjectId || props.filtering) return -1
    return flatItems.findIndex(
      (entry) => entry.kind === "project-header" && entry.project.id === revealingProjectId,
    )
  }, [flatItems, props.filtering, revealingProjectId])

  const renderItem = (item: WorkSidebarFlatItem, flatIndex: number) => {
    switch (item.kind) {
      case "working-header":
        return <WorkingSectionHeaderRow count={item.count} waitingCount={item.waitingCount} />
      case "working-thread":
        return (
          <div className="pb-0.5">
            <ThreadRow
              thread={item.thread}
              active={item.thread.channelId === props.activeChannelId}
              secondaryActive={false}
              contextLabel={props.resolveContextLabel(item.thread)}
              variant="working"
              section="working"
              onSelect={props.onSelectThread}
              onRename={props.onRenameThread}
              onTogglePin={props.onTogglePinThread}
              onToggleArchive={props.onToggleArchiveThread}
              onDelete={props.onDeleteThread}
            />
          </div>
        )
      case "pinned-header":
        return <PinnedSectionHeaderRow count={item.count} hasTopGap={item.hasTopGap} />
      case "pinned-drop-zone":
        return <PinnedDropZoneRow hasTopGap={item.hasTopGap} />
      case "pinned-thread":
        return (
          <div className="pb-0.5">
            <ThreadRow
              thread={item.thread}
              active={item.thread.channelId === props.activeChannelId}
              secondaryActive={primaryActiveSection !== "pinned"}
              unread={item.isUnread}
              contextLabel={props.resolveContextLabel(item.thread)}
              variant="pinned"
              section="pinned"
              onSelect={props.onSelectThread}
              onRename={props.onRenameThread}
              onTogglePin={props.onTogglePinThread}
              onToggleArchive={props.onToggleArchiveThread}
              onDelete={props.onDeleteThread}
            />
          </div>
        )
      case "projects-header":
        return <ProjectsSectionHeaderRow hasTopGap={item.hasTopGap} onOpenAddProject={props.onOpenAddProject} />
      case "projects-empty":
        return (
          <div className="pb-0.5">
            <button
              type="button"
              onClick={props.onOpenAddProject}
              className="flex min-h-7.5 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:min-h-8 sm:py-1"
            >
              <FolderPlus className="size-3.5 shrink-0 opacity-75" />
              <span>Add a folder…</span>
            </button>
          </div>
        )
      case "project-header":
        return (
          <div className="pb-0.5">
            <ProjectHeaderRow
              project={item.project}
              collapsed={item.collapsed}
              threadCount={item.threadCount}
              waitingCount={item.waitingCount}
              runningCount={item.runningCount}
              unreadCount={item.unreadCount}
              failedCount={item.failedCount}
              machine={item.project.machineId ? props.machineMap.get(item.project.machineId) : undefined}
              multiMachine={props.multiMachine}
              filtering={props.filtering}
              createDisabled={props.createDisabled}
              onToggleCollapse={handleToggleCollapse}
              onNewThread={props.onNewThread}
              onDeleteProject={props.onDeleteProject}
            />
          </div>
        )
      case "project-draft": {
        const revealRank =
          revealingProjectId === item.projectId && revealingHeaderIndex >= 0
            ? flatIndex - revealingHeaderIndex - 1
            : -1
        return (
          <div
            className={cn(
              "relative pb-0.5 pl-5.5 before:pointer-events-none before:absolute before:left-[14.5px] before:w-px before:bg-border/60",
              item.isFirstInProject ? "before:top-1" : "before:top-0",
              item.isLastInProject ? "before:bottom-1" : "before:bottom-0",
              revealRank >= 0 && "alook-work-row-reveal",
            )}
            style={revealRank >= 0 ? { animationDelay: `${Math.min(revealRank, 5) * 18}ms` } : undefined}
          >
            <DraftThreadRow
              section="project"
              projectId={item.projectId}
              onSelect={props.onSelectThread}
            />
          </div>
        )
      }
      case "project-thread": {
        const revealRank =
          revealingProjectId === item.projectId && revealingHeaderIndex >= 0
            ? flatIndex - revealingHeaderIndex - 1
            : -1
        return (
          <div
            className={cn(
              "relative pb-0.5 pl-5.5 before:pointer-events-none before:absolute before:left-[14.5px] before:w-px before:bg-border/60",
              item.isFirstInProject ? "before:top-1" : "before:top-0",
              item.isLastInProject ? "before:bottom-1" : "before:bottom-0",
              revealRank >= 0 && "alook-work-row-reveal",
            )}
            style={revealRank >= 0 ? { animationDelay: `${Math.min(revealRank, 5) * 18}ms` } : undefined}
          >
            <ThreadRow
              thread={item.thread}
              active={item.thread.channelId === props.activeChannelId}
              secondaryActive={primaryActiveSection !== "canonical"}
              unread={item.isUnread}
              section="project"
              onSelect={props.onSelectThread}
              onRename={props.onRenameThread}
              onTogglePin={props.onTogglePinThread}
              onToggleArchive={props.onToggleArchiveThread}
              onDelete={props.onDeleteThread}
            />
          </div>
        )
      }
      case "project-cap-toggle": {
        const revealRank =
          revealingProjectId === item.projectId && revealingHeaderIndex >= 0
            ? flatIndex - revealingHeaderIndex - 1
            : -1
        return (
          <div
            className={cn(
              "relative pb-0.5 pl-5.5 before:pointer-events-none before:absolute before:top-0 before:left-[14.5px] before:w-px before:bg-border/60",
              item.isLastInProject ? "before:bottom-1" : "before:bottom-0",
              revealRank >= 0 && "alook-work-row-reveal",
            )}
            style={revealRank >= 0 ? { animationDelay: `${Math.min(revealRank, 5) * 18}ms` } : undefined}
          >
            <button
              type="button"
              onClick={() => props.onToggleCap(item.projectId)}
              className={cn(
                "flex h-7 min-h-7 w-full items-center rounded-md px-2 text-left text-xs font-medium transition-colors hover:bg-sidebar-accent/40 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                item.mode === "more" ? "text-muted-foreground/80" : "text-muted-foreground/75",
              )}
            >
              {item.mode === "more" ? `Show ${item.hiddenCount} more` : "Show less"}
            </button>
          </div>
        )
      }
      case "scratch-header":
        return (
          <ScratchSectionHeaderRow
            hasTopGap={item.hasTopGap}
            hasDefaultMachine={props.hasDefaultMachine}
            createDisabled={props.createDisabled}
            onNewThread={props.onNewScratchThread}
          />
        )
      case "scratch-empty":
        return (
          <div className="pb-0.5">
            <button
              type="button"
              disabled={props.createDisabled}
              onClick={props.onNewScratchThread}
              className="flex min-h-7.5 w-full cursor-pointer items-center gap-2 rounded-md px-2 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:bg-sidebar-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8 sm:py-1"
            >
              <Plus className="size-3.5 shrink-0 opacity-75" />
              <span>{props.hasDefaultMachine ? "Start a quick idea…" : "Connect a machine first…"}</span>
            </button>
          </div>
        )
      case "scratch-draft":
        return (
          <div className="pb-0.5">
            <DraftThreadRow
              section="scratch"
              onSelect={props.onSelectThread}
            />
          </div>
        )
      case "scratch-thread":
        return (
          <div className="pb-0.5">
            <ThreadRow
              thread={item.thread}
              active={item.thread.channelId === props.activeChannelId}
              secondaryActive={primaryActiveSection !== "canonical"}
              unread={item.isUnread}
              machine={item.thread.machineId ? props.machineMap.get(item.thread.machineId) : undefined}
              showMachine={props.multiMachine}
              section="scratch"
              onSelect={props.onSelectThread}
              onRename={props.onRenameThread}
              onTogglePin={props.onTogglePinThread}
              onToggleArchive={props.onToggleArchiveThread}
              onDelete={props.onDeleteThread}
            />
          </div>
        )
      case "scratch-cap-toggle":
        return (
          <div className="pb-0.5">
            <button
              type="button"
              onClick={() => props.onToggleScratchExpanded(item.mode === "more")}
              className={cn(
                "flex h-7 min-h-7 w-full items-center rounded-md px-2 text-left text-xs font-medium transition-colors hover:bg-sidebar-accent/40 hover:text-foreground",
                item.mode === "more" ? "text-muted-foreground/80" : "text-muted-foreground/75",
              )}
            >
              {item.mode === "more" ? `Show ${item.hiddenCount} more` : "Show less"}
            </button>
          </div>
        )
      case "archived-header":
        return (
          <ArchivedSectionHeaderRow
            count={item.count}
            open={item.open}
            hasTopGap={item.hasTopGap}
            onToggleOpen={props.onToggleArchivedOpen}
          />
        )
      case "archived-drop-zone":
        return <ArchivedDropZoneRow hasTopGap={item.hasTopGap} />
      case "archived-thread":
        return (
          <div className="pb-0.5">
            <ThreadRow
              thread={item.thread}
              active={item.thread.channelId === props.activeChannelId}
              secondaryActive={false}
              contextLabel={props.resolveContextLabel(item.thread)}
              section="archived"
              onSelect={props.onSelectThread}
              onRename={props.onRenameThread}
              onTogglePin={props.onTogglePinThread}
              onToggleArchive={props.onToggleArchiveThread}
              onDelete={props.onDeleteThread}
            />
          </div>
        )
    }
  }

  return (
    <div
      ref={virtualizer.containerRef}
      data-testid="work-threads-virtual-list"
      className="relative w-full shrink-0"
      style={{ height: virtualizer.getTotalSize() }}
    >
      {virtualItems.map((virtualItem) => {
        const item = flatItems[virtualItem.index]
        if (!item) return null
        return (
          <div
            key={item.key}
            data-index={virtualItem.index}
            ref={virtualizer.measureElement}
            className="absolute top-0 left-0 w-full"
            style={{ transform: `translateY(${virtualItem.start}px)` }}
          >
            {renderItem(item, virtualItem.index)}
          </div>
        )
      })}
    </div>
  )
}
