"use client"

import { memo, useEffect, useRef } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { Folder } from "@/components/icons/lucide";
import { RailIndicator } from "./rail-indicator"
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip"
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  isKeyboardContextMenu,
} from "@/components/ui/context-menu"
import { ServerIcon } from "@/components/community/server-icon"
import { tid } from "@/lib/community/testids"
import type { FolderServer } from "@/lib/community/models/navigation"
import { RailDndBinding, type RailDndController } from "./use-server-rail-dnd"
import { useDndContextMenu } from "../use-dnd-context-menu"

type RailFolderProps = {
  folderId: string
  name: string
  open: boolean
  active: boolean
  unread: boolean
  onToggle: () => void
  onUngroup?: () => void
  folderServers: FolderServer[]
  dragging?: boolean
  dnd?: RailDndController
  dragDescriptionId?: string
}

function RailFolderImpl({ folderId, name, open, active, unread, onToggle, onUngroup, folderServers, dragging, dnd, dragDescriptionId }: RailFolderProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const [tooltipOpen, setTooltipOpen] = useAtom(useCreateAtom(false))
  const [menuActivated, setMenuActivated] = useAtom(useCreateAtom(false))
  const menu = useDndContextMenu({
    canOpen: true,
    canDrag: () => dnd?.latest.current.canStart() ?? false,
    suppressOpen: () => dnd?.suppressClick() ?? false,
  })
  useEffect(() => { if (dragging) setTooltipOpen(false) }, [dragging, setTooltipOpen])
  const activateMenu = menuActivated ? undefined : () => setMenuActivated(true)

  const triggerNode = (
    <div
      ref={rootRef}
      data-rail-active-tab-target={active ? "folder" : undefined}
      className="group relative flex h-10 w-full justify-center"
      onPointerEnter={activateMenu}
      onPointerDownCapture={activateMenu}
      onFocusCapture={activateMenu}
      onKeyDownCapture={(event) => {
        activateMenu?.()
        if (isKeyboardContextMenu(event.nativeEvent)) dnd?.resumeClick()
      }}
      onContextMenuCapture={activateMenu}
    >
      {dnd && <RailDndBinding dnd={dnd} entity={{ kind: "folder", id: folderId }} element={rootRef} handle={buttonRef} />}
      <RailIndicator active={active} unread={unread} hidden={dragging || open} testId={tid.serverRailFolderIndicator(folderId)} />
      <div data-rail-active-tab-box="" className="relative size-10 shrink-0">
        <button ref={buttonRef} data-testid={tid.serverRailFolder(folderId)} aria-label={name} aria-expanded={open}
          aria-describedby={dragDescriptionId} data-dragging={dragging || undefined}
          onClick={onToggle} style={{ opacity: dragging ? 0.3 : 1 }}
          className="absolute left-1/2 top-1/2 grid size-11 -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-xl text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none active:cursor-grabbing [-webkit-touch-callout:none]">
          <RailFolderIcon open={open} folderServers={folderServers} />
        </button>
      </div>
    </div>
  )

  return (
    <ContextMenu actionsRef={menu.actionsRef} onOpenChange={menu.onOpenChange}>
      <Tooltip open={!dragging && tooltipOpen} onOpenChange={setTooltipOpen}>
        <ContextMenuTrigger
          render={<TooltipTrigger render={triggerNode} />}
          {...menu.triggerProps}
        />
        <TooltipContent side="right" sideOffset={8}>{name}</TooltipContent>
      </Tooltip>
      {menuActivated && (
        <ContextMenuContent className="w-48">
          <div className="truncate px-2 py-1 text-xs font-semibold text-muted-foreground">
            {name}
          </div>
          <ContextMenuItem onClick={onToggle}>
            {open ? "Collapse folder" : "Expand folder"}
          </ContextMenuItem>
          {onUngroup && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem onClick={onUngroup}>
                Ungroup folder
              </ContextMenuItem>
            </>
          )}
        </ContextMenuContent>
      )}
    </ContextMenu>
  )
}
export function RailFolderIcon({ open, folderServers }: Pick<RailFolderProps, "open" | "folderServers">) {
  return open ? <Folder className="pointer-events-none size-6" /> : (
    <span className="pointer-events-none grid size-10 grid-cols-2 gap-1 p-2">
      {Array.from({ length: 4 }).map((_, index) => {
        const server = folderServers[index]
        return server ? <ServerIcon key={server.id} id={server.id} name={server.name} initial={server.initial}
          icon={server.icon} size={10} fontSize={7} decorativeInitial
          className={`relative grid aspect-square place-items-center overflow-hidden rounded-sm text-[7px] font-semibold ${server.icon ? "bg-card text-muted-foreground" : "text-white [text-shadow:0_1px_1px_rgb(0_0_0/0.35)]"}`} />
          : <span key={index} className="aspect-square rounded-sm bg-card/50" />
      })}
    </span>
  )
}
export function railFolderPropsEqual(prev: RailFolderProps, next: RailFolderProps) {
  if (prev.folderId !== next.folderId || prev.name !== next.name || prev.open !== next.open || prev.active !== next.active || prev.unread !== next.unread || prev.dragging !== next.dragging || prev.dnd !== next.dnd || prev.dragDescriptionId !== next.dragDescriptionId || Boolean(prev.onUngroup) !== Boolean(next.onUngroup) || prev.folderServers.length !== next.folderServers.length) return false
  return prev.folderServers.every((server, index) => {
    const other = next.folderServers[index]
    return !!other && server.id === other.id && server.initial === other.initial && server.name === other.name && server.icon === other.icon
  })
}
export const RailFolder = memo(RailFolderImpl, railFolderPropsEqual)
