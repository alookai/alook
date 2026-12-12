"use client"

import { useContext, useMemo, type ReactNode, type RefObject } from "react"
import { DndContext, DndProvider, useDragDropManager } from "react-dnd"
import { createVerticalStrength, useDndScrolling } from "react-dnd-scrolling"
import { CommunityHTML5Backend } from "./community-html5-backend"
import { TouchBackend } from "react-dnd-touch-backend"
import { MouseTransition, MultiBackend, TouchTransition } from "dnd-multi-backend"

export const communityTouchHoldDelay = 500

export const communityDndOptions = {
  backends: [
    { id: "html5", backend: CommunityHTML5Backend, transition: MouseTransition },
    {
      id: "touch", backend: TouchBackend, transition: TouchTransition,
      options: { delayTouchStart: communityTouchHoldDelay, touchSlop: 8, enableMouseEvents: false, enableKeyboardEvents: true, ignoreContextMenu: true },
    },
  ],
}

export function CommunityDndProvider({ children }: { children: ReactNode }) {
  const { dragDropManager } = useContext(DndContext)
  if (dragDropManager) return children
  return <DndProvider backend={MultiBackend} options={communityDndOptions} context={typeof window === "undefined" ? undefined : window}>{children}</DndProvider>
}

export { useDndCancellation } from "@/hooks/community/use-dnd-cancellation"

export function useCommunityDndScrolling(ref: RefObject<HTMLElement | null>, itemType: string) {
  const manager = useDragDropManager()
  const options = useMemo(() => {
    const strength = createVerticalStrength(80)
    return {
      horizontalStrength: () => 0,
      verticalStrength: (box: Parameters<typeof strength>[0], point: Parameters<typeof strength>[1]) => manager.getMonitor().getItemType() === itemType ? strength(box, point) : 0,
    }
  }, [manager, itemType])
  useDndScrolling(ref, options)
}
