"use client"

import { memo } from "react"
import { FolderPlus } from "lucide-react"
import {
  Archive,
  ChevronRight,
  CircleHelp,
  Pin,
  Plus,
} from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
import { useWorkSidebarDropZone } from "@/hooks/community/use-work-threads-dnd"
import { cn } from "@/lib/utils"

const PINNED_ZONE_TARGET = { kind: "pinned-zone" } as const
const SCRATCH_ZONE_TARGET = { kind: "scratch-zone" } as const
const ARCHIVED_ZONE_TARGET = { kind: "archived-zone" } as const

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
      className="flex min-h-7 items-center justify-between px-2 py-0.5 text-xs font-semibold text-muted-foreground/80 select-none"
    >
      <span>Working</span>
      <span className="inline-flex items-center gap-1 font-mono text-xs tabular-nums">
        {waitingCount > 0 && (
          <>
            <span
              data-testid="work-working-shelf-waiting-count"
              className="inline-flex items-center gap-0.5 text-warning"
              aria-label={`${waitingCount} waiting for input`}
            >
              <CircleHelp className="size-3" aria-hidden="true" />
              <span>{waitingCount}</span>
            </span>
            <span aria-hidden="true" className="text-muted-foreground/45">·</span>
          </>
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
    <div className={cn("pb-0.5", hasTopGap && "pt-1 sm:pt-2")}>
      <div data-slot="dm-sidebar-contacts-header" className="flex min-h-6.5 items-center justify-between px-2 py-0 text-xs font-semibold text-muted-foreground/80 select-none sm:min-h-7 sm:py-0.5">
        <span>Folders</span>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="work-add-project-button"
          tooltip="Add folder"
          className="-mr-1.25 size-6 rounded-md text-muted-foreground hover:text-foreground"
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
    <div className={cn("pb-0.5", hasTopGap && "pt-1 sm:pt-2")}>
      <div
        ref={connectDropZone}
        data-testid="work-pinned-section"
        data-drop-zone="pinned"
        data-drop-over={isOver ? "true" : undefined}
        data-slot="dm-sidebar-contacts-header"
        className={cn(
          "flex min-h-6.5 items-center justify-between rounded-md px-2 py-0 text-xs font-semibold text-muted-foreground/80 transition-colors select-none sm:min-h-7 sm:py-0.5",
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
    <div className={cn("pb-0.5", hasTopGap && "pt-1 sm:pt-2")}>
      <div
        ref={connectDropZone}
        data-testid="work-pinned-drop-zone"
        data-drop-zone="pinned"
        data-drop-over={isOver ? "true" : undefined}
        className={cn(
          "flex min-h-7.5 items-center gap-1.5 rounded-md border border-dashed px-2 py-0.5 text-xs transition-colors sm:min-h-8 sm:py-1",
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
    <div className={cn("pb-0.5", hasTopGap && "pt-1 sm:pt-2")}>
      <div
        ref={connectDropZone}
        data-testid="work-scratch-section"
        data-drop-zone="scratch"
        data-drop-over={isOver ? "true" : undefined}
        data-slot="dm-sidebar-contacts-header"
        className={cn(
          "flex min-h-6.5 items-center justify-between rounded-md px-2 py-0 text-xs font-semibold text-muted-foreground/80 transition-colors select-none sm:min-h-7 sm:py-0.5",
          isOver && "bg-primary/5 ring-1 ring-primary/50",
        )}
      >
        <span>Ideas</span>
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="work-new-scratch-button"
          tooltip={hasDefaultMachine ? "New idea" : "Connect a machine first"}
          tooltipWhenDisabled
          disabled={createDisabled || !hasDefaultMachine}
          className="-mr-1.25 size-6 rounded-md text-muted-foreground hover:text-foreground"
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
    <div className={cn(hasTopGap && "pt-1 pb-0.5 sm:pt-2")}>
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
          data-slot="dm-sidebar-contacts-header"
          onClick={onToggleOpen}
          className="flex min-h-7 w-full items-center justify-between rounded-md px-2 py-0.5 text-left text-xs font-semibold text-muted-foreground/80 transition-colors hover:bg-sidebar-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:py-1"
        >
          <span className="inline-flex items-center gap-2">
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
    <div className={cn("pb-0.5", hasTopGap && "pt-1 sm:pt-2")}>
      <div
        ref={connectDropZone}
        data-testid="work-archived-drop-zone"
        data-drop-zone="archived"
        data-drop-over={isOver ? "true" : undefined}
        className={cn(
          "flex min-h-7.5 items-center gap-1.5 rounded-md border border-dashed px-2 py-0.5 text-xs transition-colors sm:min-h-8 sm:py-1",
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
