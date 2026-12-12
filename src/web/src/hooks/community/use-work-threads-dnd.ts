"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type KeyboardEvent,
  type RefObject,
  type SyntheticEvent,
} from "react"
import { useDrag, useDragDropManager, useDrop, type DropTargetMonitor } from "react-dnd"
import { createStore, useSelector, type Store } from "@tanstack/react-store"
import { useDndCancellation } from "./use-dnd-cancellation"
import {
  resolveWorkSidebarDrop,
  resolveWorkSidebarDropFeedback,
  resolveWorkSidebarPlacement,
  WORK_SIDEBAR_DND_ITEM_TYPE,
  workSidebarDragItemFlatKey,
  workSidebarDragItemKey,
  workSidebarZoneFeedbackKey,
  type WorkSidebarDragItem,
  type WorkSidebarDropAction,
  type WorkSidebarDropContext,
  type WorkSidebarDropFeedbackPlacement,
  type WorkSidebarDropTarget,
} from "@/lib/community/work/work-threads-sidebar-dnd"

type OwnedWorkSidebarDragItem = WorkSidebarDragItem & {
  owner: object
}

type TargetId = ReturnType<DropTargetMonitor["getHandlerId"]>

type RegisteredWorkDropTarget = {
  resolve: (
    item: OwnedWorkSidebarDragItem,
    point: { x: number; y: number } | null,
  ) => { target: WorkSidebarDropTarget; action: WorkSidebarDropAction } | null
}

type WorkSidebarDndFeedback = {
  targetId: NonNullable<TargetId>
  targetKey: string
  placement: WorkSidebarDropFeedbackPlacement
  action: WorkSidebarDropAction
}

type WorkSidebarDndSnapshot = {
  activeItem: WorkSidebarDragItem | null
  feedback: WorkSidebarDndFeedback | null
}

export type WorkSidebarDndController = {
  owner: object
  store: Store<WorkSidebarDndSnapshot>
  targets: Map<NonNullable<TargetId>, RegisteredWorkDropTarget>
  getContext: () => WorkSidebarDropContext
  begin: (item: WorkSidebarDragItem) => OwnedWorkSidebarDragItem
  finish: (didDrop: boolean) => void
  executeAction: (action: WorkSidebarDropAction) => void
  clearFeedbackForTarget: (targetId: NonNullable<TargetId>) => void
  suppressClick: () => boolean
  resumeClick: () => void
}

const EMPTY_DND_STORE = createStore<WorkSidebarDndSnapshot>({
  activeItem: null,
  feedback: null,
})

export const WorkSidebarDndContext = createContext<WorkSidebarDndController | null>(null)

function sameFeedback(a: WorkSidebarDndFeedback | null, b: WorkSidebarDndFeedback | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.targetId === b.targetId
    && a.targetKey === b.targetKey
    && a.placement === b.placement
    && a.action.type === b.action.type
  )
}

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
  const store = useMemo(
    () => createStore<WorkSidebarDndSnapshot>({ activeItem: null, feedback: null }),
    [],
  )
  const targets = useMemo(() => new Map<NonNullable<TargetId>, RegisteredWorkDropTarget>(), [])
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

  useLayoutEffect(() => {
    const monitor = manager.getMonitor()
    const syncSnapshot = () => {
      const item = monitor.getItem() as OwnedWorkSidebarDragItem | null
      const active =
        monitor.isDragging()
        && monitor.getItemType() === WORK_SIDEBAR_DND_ITEM_TYPE
        && item?.owner === owner
      if (!active && draggingRef.current) {
        finish()
      }
      const activeItem: WorkSidebarDragItem | null = active && item ? item : null
      let nextFeedback: WorkSidebarDndFeedback | null = null
      if (active && item) {
        const point = monitor.getClientOffset()
        const targetIds = monitor.getTargetIds()
        for (let i = targetIds.length - 1; i >= 0; i -= 1) {
          const targetId = targetIds[i]
          if (targetId === undefined || targetId === null) continue
          const registered = targets.get(targetId)
          if (!registered) continue
          const resolved = registered.resolve(item, point)
          if (!resolved) continue
          const visual = resolveWorkSidebarDropFeedback(resolved.target, resolved.action)
          nextFeedback = {
            targetId,
            targetKey: visual.targetKey,
            placement: visual.placement,
            action: resolved.action,
          }
          break
        }
      }
      const prev = store.get()
      if (prev.activeItem !== activeItem || !sameFeedback(prev.feedback, nextFeedback)) {
        store.setState(() => ({ activeItem, feedback: nextFeedback }))
      }
    }
    syncSnapshot()
    const unsubState = monitor.subscribeToStateChange(syncSnapshot)
    const unsubOffset = monitor.subscribeToOffsetChange(syncSnapshot)
    return () => {
      unsubState()
      unsubOffset()
    }
  }, [finish, manager, owner, store, targets])

  useEffect(() => () => {
    clearSuppressTimer()
    draggingRef.current = false
    suppressedRef.current = false
    store.setState(() => ({ activeItem: null, feedback: null }))
    const monitor = manager.getMonitor()
    const item = monitor.getItem() as OwnedWorkSidebarDragItem | null
    if (monitor.isDragging() && monitor.getItemType() === WORK_SIDEBAR_DND_ITEM_TYPE && item?.owner === owner) {
      manager.getActions().endDrag()
    }
  }, [clearSuppressTimer, manager, owner, store])

  return useMemo<WorkSidebarDndController>(() => ({
    owner,
    store,
    targets,
    getContext: () => latestRef.current.context,
    begin: (item) => {
      clearSuppressTimer()
      draggingRef.current = true
      suppressedRef.current = false
      return { ...item, owner }
    },
    finish: () => finish(),
    executeAction: (action) => {
      latestRef.current.onAction(action)
    },
    clearFeedbackForTarget: (targetId) => {
      const prev = store.get()
      if (prev.feedback?.targetId === targetId) {
        store.setState(() => ({ activeItem: prev.activeItem, feedback: null }))
      }
    },
    suppressClick: () => draggingRef.current || suppressedRef.current,
    resumeClick: () => {
      if (!draggingRef.current) {
        clearSuppressTimer()
        suppressedRef.current = false
      }
    },
  }), [clearSuppressTimer, finish, owner, store, targets])
}

export function useWorkSidebarDragZoneVisibility(): {
  isDraggingActiveThread: boolean
  isDraggingUnpinnedActiveThread: boolean
  activeDragFlatKey: string | null
} {
  const controller = useContext(WorkSidebarDndContext)
  const store = controller?.store ?? EMPTY_DND_STORE
  const isDraggingActiveThread = useSelector(
    store,
    (state) => Boolean(state.activeItem?.kind === "thread" && !state.activeItem.archived),
  )
  const isDraggingUnpinnedActiveThread = useSelector(
    store,
    (state) => Boolean(state.activeItem?.kind === "thread" && !state.activeItem.archived && !state.activeItem.pinned),
  )
  const activeDragFlatKey = useSelector(
    store,
    (state) => workSidebarDragItemFlatKey(state.activeItem),
  )
  return { isDraggingActiveThread, isDraggingUnpinnedActiveThread, activeDragFlatKey }
}

export function useWorkSidebarRowShell({
  dragItemKey,
  feedbackTargetKey,
  zoneTargetKey,
}: {
  dragItemKey: string
  feedbackTargetKey?: string
  zoneTargetKey?: string
}) {
  const controller = useContext(WorkSidebarDndContext)
  const store = controller?.store ?? EMPTY_DND_STORE
  const elementRef = useRef<HTMLElement | null>(null)
  const pressAllowsDragRef = useRef(true)
  const dragConnectRef = useRef<((node: HTMLElement | null) => void) | null>(null)
  const dropConnectRef = useRef<((node: HTMLElement | null) => void) | null>(null)

  const isDragging = useSelector(store, (state) =>
    state.activeItem ? workSidebarDragItemKey(state.activeItem) === dragItemKey : false,
  )
  const dropPlacement = useSelector(store, (state) =>
    feedbackTargetKey && state.feedback?.targetKey === feedbackTargetKey ? state.feedback.placement : null,
  )
  const isZoneOver = useSelector(store, (state) =>
    Boolean(zoneTargetKey && state.feedback?.targetKey === zoneTargetKey && state.feedback.placement === "inside"),
  )

  const setNodeRef = useCallback((node: HTMLElement | null) => {
    elementRef.current = node
    dragConnectRef.current?.(node)
    dropConnectRef.current?.(node)
  }, [])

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

  const dropLineSide: "top" | "bottom" | null =
    dropPlacement === "before" ? "top" : dropPlacement === "after" ? "bottom" : null

  return {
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
  }
}

export function useWorkSidebarDragBinding({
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
  const controller = useContext(WorkSidebarDndContext)
  const itemRef = useRef(item)
  useLayoutEffect(() => {
    itemRef.current = item
  }, [item])

  const [, drag] = useDrag<OwnedWorkSidebarDragItem, void, Record<string, never>>(
    () => ({
      type: WORK_SIDEBAR_DND_ITEM_TYPE,
      canDrag: () => Boolean(controller && pressAllowsDragRef.current),
      item: () => controller!.begin(itemRef.current),
      end: (_dragItem, monitor) => {
        controller?.finish(monitor.didDrop())
      },
    }),
    [controller, pressAllowsDragRef],
  )

  useLayoutEffect(() => {
    const connect = (node: HTMLElement | null) => {
      drag(node)
    }
    dragConnectRef.current = connect
    if (elementRef.current) connect(elementRef.current)
    return () => {
      if (dragConnectRef.current === connect) dragConnectRef.current = null
      drag(null)
    }
  }, [drag, dragConnectRef, elementRef])
}

export function useWorkSidebarDropBinding({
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
  const controller = useContext(WorkSidebarDndContext)
  const lastPlacementRef = useRef<{ dragKey: string; placement: "before" | "after" } | null>(null)
  const resolveTargetRef = useRef(resolveTarget)
  useLayoutEffect(() => {
    resolveTargetRef.current = resolveTarget
  }, [resolveTarget])

  const resolve = useCallback(
    (
      dragged: OwnedWorkSidebarDragItem,
      point: { x: number; y: number } | null,
    ): { target: WorkSidebarDropTarget; action: WorkSidebarDropAction } | null => {
      if (!controller || dragged.owner !== controller.owner) return null
      const needsRect =
        needsPlacement
        && !(dragged.kind === "thread" && dragged.sourceVariant === "pinned")
      let placement: "before" | "after" = "before"
      if (needsRect) {
        const dragKey = workSidebarDragItemKey(dragged)
        const previous = lastPlacementRef.current?.dragKey === dragKey ? lastPlacementRef.current.placement : null
        const node = elementRef.current
        placement = point && node
          ? resolveWorkSidebarPlacement(point.y, node.getBoundingClientRect(), previous)
          : (previous ?? "before")
        lastPlacementRef.current = { dragKey, placement }
      }
      const target = resolveTargetRef.current(placement)
      const action = resolveWorkSidebarDrop(dragged, target, controller.getContext())
      return action ? { target, action } : null
    },
    [controller, elementRef, needsPlacement],
  )

  const [{ targetId }, drop] = useDrop<OwnedWorkSidebarDragItem, void, { targetId: TargetId }>(
    () => ({
      accept: WORK_SIDEBAR_DND_ITEM_TYPE,
      canDrop: (dragged, monitor) => {
        if (!controller || dragged.owner !== controller.owner) return false
        const handlerId = monitor.getHandlerId()
        const currentFeedback = controller.store.get().feedback
        if (currentFeedback && handlerId !== null && currentFeedback.targetId === handlerId) {
          return true
        }
        return resolve(dragged, monitor.getClientOffset()) !== null
      },
      drop: (dragged, monitor) => {
        if (!controller || monitor.didDrop()) return
        const resolved = resolve(dragged, monitor.getClientOffset())
        if (resolved) controller.executeAction(resolved.action)
      },
      collect: (monitor) => ({
        targetId: monitor.getHandlerId(),
      }),
    }),
    [controller, resolve],
  )

  useLayoutEffect(() => {
    const connect = (node: HTMLElement | null) => {
      drop(node)
    }
    dropConnectRef.current = connect
    if (elementRef.current) connect(elementRef.current)
    if (controller && targetId !== null) {
      controller.targets.set(targetId, { resolve })
    }
    return () => {
      if (dropConnectRef.current === connect) dropConnectRef.current = null
      drop(null)
      if (controller && targetId !== null) {
        controller.targets.delete(targetId)
        controller.clearFeedbackForTarget(targetId)
      }
    }
  }, [controller, drop, dropConnectRef, elementRef, resolve, targetId])
}

export function useWorkSidebarDropZone({
  target,
}: {
  target: Exclude<WorkSidebarDropTarget, { kind: "project-row" } | { kind: "thread-row" }>
}) {
  const controller = useContext(WorkSidebarDndContext)
  const store = controller?.store ?? EMPTY_DND_STORE
  const targetKey = workSidebarZoneFeedbackKey(target)

  const resolve = useCallback(
    (dragged: OwnedWorkSidebarDragItem) => {
      if (!controller || dragged.owner !== controller.owner) return null
      const action = resolveWorkSidebarDrop(dragged, target, controller.getContext())
      return action ? { target, action } : null
    },
    [controller, target],
  )

  const [{ targetId }, drop] = useDrop<OwnedWorkSidebarDragItem, void, { targetId: TargetId }>(
    () => ({
      accept: WORK_SIDEBAR_DND_ITEM_TYPE,
      canDrop: (dragged, monitor) => {
        if (!controller || dragged.owner !== controller.owner) return false
        const handlerId = monitor.getHandlerId()
        const currentFeedback = controller.store.get().feedback
        if (currentFeedback && handlerId !== null && currentFeedback.targetId === handlerId) {
          return true
        }
        return resolve(dragged) !== null
      },
      drop: (dragged, monitor) => {
        if (!controller || monitor.didDrop()) return
        const resolved = resolve(dragged)
        if (resolved) controller.executeAction(resolved.action)
      },
      collect: (monitor) => ({
        targetId: monitor.getHandlerId(),
      }),
    }),
    [controller, resolve],
  )

  useLayoutEffect(() => {
    if (!controller || targetId === null) return
    controller.targets.set(targetId, { resolve })
    return () => {
      controller.targets.delete(targetId)
      controller.clearFeedbackForTarget(targetId)
    }
  }, [controller, resolve, targetId])

  const isOver = useSelector(store, (state) => state.feedback?.targetKey === targetKey)

  const connectDropZone = useCallback(
    (node: HTMLElement | null) => {
      drop(node)
    },
    [drop],
  )

  return { connectDropZone, isOver }
}
