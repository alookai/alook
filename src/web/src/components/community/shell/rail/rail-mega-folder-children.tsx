"use client"

import { useMemo, type ReactNode, type RefObject } from "react"
import type { NavigationServer } from "@/lib/community/models/navigation"
import {
  RAIL_END_DROP_ACTIVE_HEIGHT,
  formatRailFocusEntity,
} from "@/lib/community/navigation/server-rail-layout"
import {
  useRailMegaFolderVirtualizer,
  type RailPinnedEntities,
} from "@/hooks/community/use-server-rail-virtualizer"
import { tid } from "@/lib/community/testids"
import { RailEndDropTarget, type RailDndController } from "./use-server-rail-dnd"

export function RailMegaFolderChildren({
  folderId,
  childrenServers,
  scrollRef,
  scrollMargin,
  pinnedEntities,
  dnd,
  endDropActive,
  renderServer,
}: {
  folderId: string
  childrenServers: readonly NavigationServer[]
  scrollRef: RefObject<HTMLDivElement | null>
  scrollMargin: number
  pinnedEntities: RailPinnedEntities
  dnd: RailDndController
  endDropActive: boolean
  renderServer: (server: NavigationServer) => ReactNode
}) {
  const childServerIds = useMemo(
    () => childrenServers.map((server) => server.id),
    [childrenServers],
  )
  const {
    virtualItems,
    totalSize,
    resolvedScrollMargin,
    bindContainer,
    measureItem,
  } = useRailMegaFolderVirtualizer({
    scrollRef,
    scrollMargin,
    childServerIds,
    pinnedEntities,
    endDropActive,
  })
  const endDropTop = totalSize - (endDropActive ? RAIL_END_DROP_ACTIVE_HEIGHT : 0)

  return (
    <div
      ref={bindContainer}
      data-slot="community-rail-mega-folder-items"
      className="relative w-full shrink-0"
      style={{ height: `${totalSize}px` }}
    >
      {virtualItems.map((virtualItem) => {
        const server = childrenServers[virtualItem.index]
        if (!server) return null
        return (
          <div
            key={server.id}
            data-index={virtualItem.index}
            ref={measureItem}
            data-rail-focus-entity={formatRailFocusEntity({ kind: "server", id: server.id })}
            className="absolute top-0 left-0 w-full"
            style={{ transform: `translateY(${virtualItem.start - resolvedScrollMargin}px)` }}
          >
            {renderServer(server)}
          </div>
        )
      })}
      <RailEndDropTarget
        dnd={dnd}
        target={{ kind: "folder-content", id: folderId }}
        testId={tid.serverRailFolderEnd(folderId)}
        active={endDropActive}
        positioned
        top={endDropTop}
      />
    </div>
  )
}
