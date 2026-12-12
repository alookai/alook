"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type SyntheticEvent,
} from "react"
import { useDrag, useDragDropManager, useDragLayer, useDrop } from "react-dnd"
import { useDndCancellation } from "./use-dnd-cancellation"
import {
  canDropOnWorkSidebarTarget,
  resolveWorkSidebarDrop,
  resolveWorkSidebarPlacement,
  WORK_SIDEBAR_DND_ITEM_TYPE,
  type WorkSidebarDragItem,
  type WorkSidebarDropAction,
  type WorkSidebarDropContext,
  type WorkSidebarDropTarget,
} from "@/lib/community/work/work-threads-sidebar-dnd"

type OwnedWorkSidebarDragItem = WorkSidebarDragItem & {
  owner: object
}

export type WorkSidebarDndController = {
  owner: object
  getContext: () => WorkSidebarDropContext
  begin: (item: WorkSidebarDragItem) => OwnedWorkSidebarDragItem
  finish: (didDrop: boolean) => void
  dispatchDrop: (item: OwnedWorkSidebarDragItem, target: WorkSidebarDropTarget) => boolean
  suppressClick: () => boolean
  resumeClick: () => void
}

export const WorkSidebarDndContext = createContext<WorkSidebarDndController | null>(null)

export function useWorkSidebarDndController({
  context,
  onAction,
}: {
  context: WorkSidebarDropContext
  onAction: (action: WorkSidebarDropAction) => void
}): WorkSidebarDndController {
  const latestRef = useRef({ context, onAction })
  useLayoutEffect(() => {
    latestRef.current = { context, onAction }
  }, [context, onAction])

  const manager = useDragDropManager()
  const owner = useMemo(() => ({}), [])
  const draggingRef = useRef(false)
  const suppressedRef = useRef(false)
  const suppressTimerRef = useRef<number | null>(null)

  const clearSuppressTimer = useCallback(() => {
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current)
      suppressTimerRef.current = null
    }
  }, [])

  const finish = useCallback(() => {
    if (!draggingRef.current) return
    draggingRef.current = false
    suppressedRef.current = true
    clearSuppressTimer()
    suppressTimerRef.current = window.setTimeout(() => {
      suppressTimerRef.current = null
      suppressedRef.current = false
    }, 0)
  }, [clearSuppressTimer])

  useDndCancellation(useCallback(() => {
    finish()
  }, [finish]))

  useEffect(() => () => {
    clearSuppressTimer()
    draggingRef.current = false
    suppressedRef.current = false
    const monitor = manager.getMonitor()
    const item = monitor.getItem() as OwnedWorkSidebarDragItem | null
    if (monitor.isDragging() && monitor.getItemType() === WORK_SIDEBAR_DND_ITEM_TYPE && item?.owner === owner) {
      manager.getActions().endDrag()
    }
  }, [clearSuppressTimer, manager, owner])

  return useMemo<WorkSidebarDndController>(() => ({
    owner,
    getContext: () => latestRef.current.context,
    begin: (item) => {
      clearSuppressTimer()
      draggingRef.current = true
      suppressedRef.current = false
      return { ...item, owner }
    },
    finish: () => finish(),
    dispatchDrop: (item, target) => {
      if (item.owner !== owner) return false
      const action = resolveWorkSidebarDrop(item, target, latestRef.current.context)
      if (!action) return false
      latestRef.current.onAction(action)
      return true
    },
    suppressClick: () => draggingRef.current || suppressedRef.current,
    resumeClick: () => {
      if (!draggingRef.current) {
        clearSuppressTimer()
        suppressedRef.current = false
      }
    },
  }), [clearSuppressTimer, finish, owner])
}

export function useWorkSidebarDragState(): { activeItem: WorkSidebarDragItem | null } {
  const controller = useContext(WorkSidebarDndContext)
  const activeItem = useDragLayer((monitor) => {
    if (!controller || !monitor.isDragging() || monitor.getItemType() !== WORK_SIDEBAR_DND_ITEM_TYPE) {
      return null
    }
    const item = monitor.getItem<OwnedWorkSidebarDragItem | null>()
    return item?.owner === controller.owner ? item : null
  })
  return { activeItem }
}

export function useWorkSidebarSortableRow({
  item,
  canDrag,
  resolveDropTarget,
}: {
  item: WorkSidebarDragItem
  canDrag: boolean
  resolveDropTarget?: (placement: "before" | "after") => WorkSidebarDropTarget
}) {
  const controller = useContext(WorkSidebarDndContext)
  const elementRef = useRef<HTMLElement | null>(null)
  const pressAllowsDragRef = useRef(true)
  const lastPlacementRef = useRef<"before" | "after">("before")
  const [hoverPlacement, setHoverPlacement] = useState<"before" | "after" | null>(null)

  const [{ isDragging }, drag] = useDrag<OwnedWorkSidebarDragItem, void, { isDragging: boolean }>(
    () => ({
      type: WORK_SIDEBAR_DND_ITEM_TYPE,
      canDrag: () => Boolean(canDrag && controller && pressAllowsDragRef.current),
      item: () => controller!.begin(item),
      end: (_dragItem, monitor) => {
        controller?.finish(monitor.didDrop())
      },
      collect: (monitor) => ({
        isDragging: monitor.isDragging(),
      }),
    }),
    [canDrag, controller, item],
  )

  const computePlacement = useCallback((clientY: number | undefined): "before" | "after" => {
    const node = elementRef.current
    if (clientY === undefined || !node) return lastPlacementRef.current
    const rect = node.getBoundingClientRect()
    const next = resolveWorkSidebarPlacement(clientY, rect, lastPlacementRef.current)
    lastPlacementRef.current = next
    return next
  }, [])

  const [{ isOverShallow, activeDragged }, drop] = useDrop<
    OwnedWorkSidebarDragItem,
    void,
    { isOverShallow: boolean; activeDragged: OwnedWorkSidebarDragItem | null }
  >(
    () => ({
      accept: WORK_SIDEBAR_DND_ITEM_TYPE,
      canDrop: (dragged) => {
        if (!controller || !resolveDropTarget || dragged.owner !== controller.owner) return false
        const ctx = controller.getContext()
        return (
          canDropOnWorkSidebarTarget(dragged, resolveDropTarget("before"), ctx)
          || canDropOnWorkSidebarTarget(dragged, resolveDropTarget("after"), ctx)
        )
      },
      hover: (dragged, monitor) => {
        if (!controller || !resolveDropTarget || dragged.owner !== controller.owner) return
        const placement = computePlacement(monitor.getClientOffset()?.y)
        const action = resolveWorkSidebarDrop(dragged, resolveDropTarget(placement), controller.getContext())
        const nextPlacement =
          action && (action.type === "reorder-projects" || action.type === "reorder-threads")
            ? placement
            : null
        setHoverPlacement((prev) => (prev === nextPlacement ? prev : nextPlacement))
      },
      drop: (dragged, monitor) => {
        setHoverPlacement(null)
        if (!controller || !resolveDropTarget || monitor.didDrop()) return
        const placement = computePlacement(monitor.getClientOffset()?.y)
        controller.dispatchDrop(dragged, resolveDropTarget(placement))
      },
      collect: (monitor) => {
        const isOverShallow = monitor.isOver({ shallow: true })
        return {
          isOverShallow,
          activeDragged: isOverShallow ? monitor.getItem() : null,
        }
      },
    }),
    [computePlacement, controller, resolveDropTarget],
  )

  const [prevOverShallow, setPrevOverShallow] = useState(false)
  if (prevOverShallow !== isOverShallow) {
    setPrevOverShallow(isOverShallow)
    if (!isOverShallow && hoverPlacement !== null) {
      setHoverPlacement(null)
    }
  }

  useEffect(() => {
    if (!isOverShallow) {
      lastPlacementRef.current = "before"
    }
  }, [isOverShallow])

  const dropLineSide: "top" | "bottom" | null = useMemo(() => {
    if (!isOverShallow || isDragging || !controller || !resolveDropTarget || !activeDragged) return null
    if (activeDragged.owner !== controller.owner) return null
    const placement = hoverPlacement ?? "before"
    const action = resolveWorkSidebarDrop(activeDragged, resolveDropTarget(placement), controller.getContext())
    if (!action || (action.type !== "reorder-projects" && action.type !== "reorder-threads")) {
      return null
    }
    return placement === "after" ? "bottom" : "top"
  }, [activeDragged, controller, hoverPlacement, isDragging, isOverShallow, resolveDropTarget])

  const setNodeRef = useCallback(
    (node: HTMLElement | null) => {
      elementRef.current = node
      drop(node)
      if (canDrag) drag(node)
      else drag(null)
    },
    [canDrag, drag, drop],
  )

  const suppressClick = useCallback(() => controller?.suppressClick() ?? false, [controller])
  const resumeClick = useCallback(
    (event?: SyntheticEvent<HTMLElement>) => {
      const target = event?.target
      const button = target instanceof Element ? target.closest("button") : null
      pressAllowsDragRef.current =
        !button
        || button === event?.currentTarget
        || button.hasAttribute("data-dnd-drag-activator")
        || !event?.currentTarget.contains(button)
      controller?.resumeClick()
    },
    [controller],
  )

  const resumeKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (event.key === "Enter" || event.key === " ") {
        controller?.resumeClick()
      }
    },
    [controller],
  )

  return {
    setNodeRef,
    isDragging,
    dropLineSide,
    suppressClick,
    resumeClick,
    resumeKeyDown,
  }
}

export function useWorkSidebarDropZone({
  target,
}: {
  target: Exclude<WorkSidebarDropTarget, { kind: "project-row" } | { kind: "thread-row" }>
}) {
  const controller = useContext(WorkSidebarDndContext)
  const [{ isOver, canDrop }, drop] = useDrop<
    OwnedWorkSidebarDragItem,
    void,
    { isOver: boolean; canDrop: boolean }
  >(
    () => ({
      accept: WORK_SIDEBAR_DND_ITEM_TYPE,
      canDrop: (dragged) => {
        if (!controller || dragged.owner !== controller.owner) return false
        return canDropOnWorkSidebarTarget(dragged, target, controller.getContext())
      },
      drop: (dragged, monitor) => {
        if (!controller || monitor.didDrop()) return
        controller.dispatchDrop(dragged, target)
      },
      collect: (monitor) => ({
        isOver: monitor.isOver() && monitor.canDrop(),
        canDrop: monitor.canDrop(),
      }),
    }),
    [controller, target],
  )

  const connectDropZone = useCallback(
    (node: HTMLElement | null) => {
      drop(node)
    },
    [drop],
  )

  return { connectDropZone, isOver, canDrop }
}
