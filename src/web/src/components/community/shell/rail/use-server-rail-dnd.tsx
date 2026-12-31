"use client"

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, type RefObject } from "react"
import { useDrag, useDragLayer, useDragDropManager, useDrop } from "react-dnd"
import { getEmptyImage } from "react-dnd-html5-backend"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useDndCancellation } from "../../community-dnd"
import { railTopLevel, railOperationAvailability, railInstructionIsAvailable, type RailContainer, type RailEntity, type RailInstruction, type RailState } from "@/lib/community/navigation/server-rail-model"

const RAIL_ITEM = "community/server-rail"
type RailDrag = { entity: RailEntity; owner: object }
type RailDrop = { instruction: RailInstruction } | { cancelled: true }
export type RailReturn = { entity: RailEntity; offset: { x: number; y: number }; element: HTMLElement }
type Options = {
  getState: () => RailState
  canStart: () => boolean
  onDragStart: (source: RailEntity) => void
  onPreview: (instruction: RailInstruction | null) => void
  onDrop: (instruction: RailInstruction) => void
  onCancel: () => void
  resetKey?: string
}

const RAIL_DND_BOUNDARY_DEADBAND = 0.06

export function railInstructionAt(
  state: RailState,
  source: RailEntity,
  target: RailEntity,
  ratio: number,
  previousOperation?: RailInstruction["operation"] | null,
): RailInstruction | null {
  const available = railOperationAvailability(state, source, target)
  const folderId = target.kind === "server" ? state.folderIds.find((id) => state.folders[id]?.includes(target.id)) : undefined
  let operation: "combine" | "reorder-before" | "reorder-after"
  if (source.kind === "server" && target.kind === "folder") {
    operation = "combine"
  } else if (folderId || source.kind !== "server") {
    if (
      (previousOperation === "reorder-before" || previousOperation === "reorder-after")
      && Math.abs(ratio - 0.5) < RAIL_DND_BOUNDARY_DEADBAND
    ) {
      operation = previousOperation
    } else {
      operation = ratio < 0.5 ? "reorder-before" : "reorder-after"
    }
  } else {
    const nearUpper = Math.abs(ratio - 0.25) < RAIL_DND_BOUNDARY_DEADBAND
    const nearLower = Math.abs(ratio - 0.75) < RAIL_DND_BOUNDARY_DEADBAND
    if (previousOperation === "reorder-before" && nearUpper) operation = "reorder-before"
    else if (previousOperation === "combine" && (nearUpper || nearLower)) operation = "combine"
    else if (previousOperation === "reorder-after" && nearLower) operation = "reorder-after"
    else operation = ratio < 0.25 ? "reorder-before" : ratio > 0.75 ? "reorder-after" : "combine"
  }
  if (operation === "reorder-after") {
    const last = folderId ? state.folders[folderId]?.at(-1) === target.id : railTopLevel(state).at(-1)?.id === target.id
    if (last) {
      const append: RailInstruction = { operation: "append", source, target: folderId ? { kind: "folder-content", id: folderId } : { kind: "root", id: "root" } }
      return railInstructionIsAvailable(state, append) ? append : null
    }
  }
  return available[operation] ? { source, target, operation } : null
}

export function useServerRailDnd(options: Options) {
  const latest = useRef(options)
  useLayoutEffect(() => { latest.current = options }, [options])
  const owner = useMemo(() => ({}), [])
  const manager = useDragDropManager()
  const returning = useCreateAtom<RailReturn | null>(null)
  const source = useRef<{ entity: RailEntity; element: HTMLElement | null } | null>(null)
  const lastOffset = useRef<{ x: number; y: number } | null>(null)
  const active = useRef(false)
  const preview = useRef<RailInstruction | null>(null)
  const suppressNextClick = useRef(false)
  const railHandlesRef = useRef(new Set<HTMLElement>())
  const detachGuardRef = useRef<(() => void) | null>(null)
  const hoverHandlers = useRef(new Map<string | symbol, () => void>())
  const dropBindersRef = useRef(new Set<(connected: boolean) => void>())
  const dropsConnectedRef = useRef(false)
  const setDropsConnected = useCallback((connected: boolean) => {
    if (dropsConnectedRef.current === connected) return
    dropsConnectedRef.current = connected
    for (const bind of dropBindersRef.current) bind(connected)
  }, [])
  const detachClickGuard = useCallback(() => {
    detachGuardRef.current?.()
    detachGuardRef.current = null
  }, [])
  const attachClickGuard = useCallback(() => {
    if (detachGuardRef.current || typeof document === "undefined") return
    const targetInRail = (target: EventTarget | null): boolean => {
      if (!(target instanceof Node)) return false
      for (const node of railHandlesRef.current) {
        if (node === target || node.contains(target)) return true
      }
      return false
    }
    const onPointerDown = () => {
      if (active.current) return
      suppressNextClick.current = false
      detachClickGuard()
    }
    const onSuppress = (event: Event) => {
      if ((!active.current && !suppressNextClick.current) || !targetInRail(event.target)) return
      event.preventDefault()
      event.stopPropagation()
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("click", onSuppress, true)
    document.addEventListener("contextmenu", onSuppress, true)
    detachGuardRef.current = () => {
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("click", onSuppress, true)
      document.removeEventListener("contextmenu", onSuppress, true)
    }
  }, [detachClickGuard])
  const updatePreview = useCallback((next: RailInstruction | null) => {
    if (next && !active.current) return
    const previous = preview.current
    if (previous?.operation === next?.operation && previous?.target.kind === next?.target.kind && previous?.target.id === next?.target.id) return
    preview.current = next
    latest.current.onPreview(next)
  }, [])
  const finish = useCallback((result?: RailDrop | null, animate = true) => {
    if (!active.current) return
    active.current = false
    setDropsConnected(manager.getMonitor().isDragging())
    suppressNextClick.current = true
    attachClickGuard()
    updatePreview(null)
    if (result && "instruction" in result) latest.current.onDrop(result.instruction)
    else {
      const offset = manager.getMonitor().getSourceClientOffset() ?? lastOffset.current
      const origin = source.current
      if (animate && origin?.element?.isConnected && offset && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        const value: RailReturn = { entity: origin.entity, element: origin.element, offset }
        returning.set(() => value)
      }
      latest.current.onCancel()
    }
    source.current = null
  }, [attachClickGuard, manager, returning, setDropsConnected, updatePreview])
  const cancel = useCallback(() => finish(), [finish])
  useDndCancellation(cancel, options.resetKey)
  const [{ background }, cancelDrop] = useDrop<RailDrag, RailDrop, { background: boolean }>(() => ({
    accept: RAIL_ITEM,
    canDrop: (item) => item.owner === owner && active.current,
    drop: (_item, monitor) => monitor.didDrop() ? undefined : { cancelled: true },
    collect: (monitor) => ({ background: monitor.isOver({ shallow: true }) }),
  }), [owner])
  useLayoutEffect(() => { if (background) updatePreview(null) }, [background, updatePreview])
  useLayoutEffect(() => {
    const bind = (connected: boolean) => {
      cancelDrop(connected ? document.body : null)
    }
    const binders = dropBindersRef.current
    binders.add(bind)
    if (active.current || manager.getMonitor().isDragging()) bind(true)
    return () => {
      binders.delete(bind)
      cancelDrop(null)
    }
  }, [cancelDrop, manager])
  useLayoutEffect(() => manager.getMonitor().subscribeToStateChange(() => {
    const dragging = manager.getMonitor().isDragging()
    setDropsConnected(dragging || active.current)
    if (active.current && manager.getMonitor().getTargetIds().length === 0) updatePreview(null)
  }), [manager, setDropsConnected, updatePreview])
  useLayoutEffect(() => manager.getMonitor().subscribeToOffsetChange(() => {
    const monitor = manager.getMonitor()
    const offset = monitor.getSourceClientOffset()
    if (active.current && offset) lastOffset.current = offset
    const topId = monitor.getTargetIds().at(-1)
    if (topId !== undefined) hoverHandlers.current.get(topId)?.()
  }), [manager])
  useLayoutEffect(() => () => {
    finish(null, false)
    detachClickGuard()
    returning.set(() => null)
  }, [detachClickGuard, finish, returning])
  return useMemo(() => ({
    owner, latest, updatePreview, finish, returning,
    isDragging: () => active.current || manager.getMonitor().isDragging(),
    registerHandle: (node: HTMLElement | null) => {
      if (!node) return () => {}
      railHandlesRef.current.add(node)
      return () => { railHandlesRef.current.delete(node) }
    },
    registerDropBinder: (bind: (connected: boolean) => void) => {
      dropBindersRef.current.add(bind)
      if (active.current || manager.getMonitor().isDragging()) bind(true)
      return () => {
        dropBindersRef.current.delete(bind)
        bind(false)
      }
    },
    getPreview: () => preview.current,
    registerHoverHandler: (handlerId: string | symbol, onOffsetChange: () => void) => {
      hoverHandlers.current.set(handlerId, onOffsetChange)
      return () => {
        if (hoverHandlers.current.get(handlerId) === onOffsetChange) hoverHandlers.current.delete(handlerId)
      }
    },
    completeReturn: (value: RailReturn) => { if (returning.get() === value) returning.set(() => null) },
    begin: (entity: RailEntity, element: HTMLElement | null = null): RailDrag | null => {
      if (!latest.current.canStart()) return null
      returning.set(() => null)
      lastOffset.current = null
      source.current = { entity, element }
      active.current = true
      attachClickGuard()
      setDropsConnected(true)
      latest.current.onDragStart(entity)
      return { entity, owner }
    },
    suppressClick: () => active.current || suppressNextClick.current,
    resumeClick: () => {
      if (!active.current) {
        suppressNextClick.current = false
        detachClickGuard()
      }
    },
    cancel: () => {
      returning.set(() => null)
      if (!active.current) return
      finish(null, false)
      if (manager.getMonitor().isDragging()) manager.getActions().endDrag()
    },
  }), [attachClickGuard, detachClickGuard, owner, updatePreview, finish, manager, returning, setDropsConnected])
}
export type RailDndController = ReturnType<typeof useServerRailDnd>

export function useServerRailDrag(dnd: RailDndController) {
  const [returning] = useAtom(dnd.returning)
  const drag = useDragLayer((monitor) => {
    const item = monitor.isDragging() && monitor.getItemType() === RAIL_ITEM ? monitor.getItem<RailDrag>() : null
    return { entity: item?.owner === dnd.owner ? item.entity : null, offset: monitor.getSourceClientOffset() }
  })
  return returning ? { entity: returning.entity, offset: returning.offset, returning } : { ...drag, returning: null }
}

export function RailDndBinding({ dnd, entity, element, handle }: {
  dnd: RailDndController
  entity: RailEntity
  element: RefObject<HTMLElement | null>
  handle: RefObject<HTMLElement | null>
}) {
  const { kind, id } = entity
  const manager = useDragDropManager()
  const [, drag, preview] = useDrag<RailDrag, RailDrop>(() => ({
    type: RAIL_ITEM,
    canDrag: () => dnd.latest.current.canStart(),
    item: () => dnd.begin(entity, handle.current),
    end: (_item, monitor) => dnd.finish(monitor.didDrop() ? monitor.getDropResult() : null),
  }), [dnd, entity.kind, entity.id])
  const instruction = useCallback((item: RailDrag, y: number | undefined) => {
    if (item.owner !== dnd.owner || y === undefined || !element.current) return null
    const rect = element.current.getBoundingClientRect()
    const currentPreview = dnd.getPreview()
    const previousOperation = currentPreview
      && currentPreview.target.kind === kind
      && currentPreview.target.id === id
      ? currentPreview.operation
      : null
    return railInstructionAt(
      dnd.latest.current.getState(),
      item.entity,
      { kind, id },
      (y - rect.top) / rect.height,
      previousOperation,
    )
  }, [dnd, element, kind, id])
  const [{ over, handlerId }, drop] = useDrop<RailDrag, RailDrop, { over: boolean; handlerId: string | symbol | null }>(() => ({
    accept: RAIL_ITEM,
    canDrop: (item, monitor) => !!instruction(item, monitor.getClientOffset()?.y),
    drop: (item, monitor) => {
      if (monitor.didDrop()) return
      const next = instruction(item, monitor.getClientOffset()?.y)
      return next ? { instruction: next } : undefined
    },
    collect: (monitor) => {
      const over = monitor.isOver({ shallow: true })
      return { over, handlerId: monitor.getHandlerId() }
    },
  }), [instruction])
  useLayoutEffect(() => {
    const monitor = manager.getMonitor()
    if (over && monitor.getTargetIds().at(-1) === handlerId) dnd.updatePreview(instruction(monitor.getItem(), monitor.getClientOffset()?.y))
  }, [dnd, manager, over, handlerId, instruction])
  useLayoutEffect(() => {
    if (handlerId == null) return
    return dnd.registerHoverHandler(handlerId, () => {
      const monitor = manager.getMonitor()
      if (monitor.getTargetIds().at(-1) !== handlerId) return
      const item = monitor.getItem() as RailDrag | null
      if (item) dnd.updatePreview(instruction(item, monitor.getClientOffset()?.y))
    })
  }, [manager, handlerId, dnd, instruction])
  useEffect(() => {
    drag(handle)
    preview(getEmptyImage(), { captureDraggingState: true })
    const unregisterHandle = dnd.registerHandle(handle.current)
    const unregisterDropBinder = dnd.registerDropBinder((connected) => {
      drop(connected ? element : null)
    })
    return () => {
      unregisterHandle()
      unregisterDropBinder()
      drag(null); preview(null); drop(null)
    }
  }, [drag, preview, drop, dnd, element, handle])
  return null
}

export function RailEndDropTarget({
  dnd,
  target,
  testId,
  active = false,
  positioned = false,
  top,
}: {
  dnd: RailDndController
  target: RailContainer
  testId: string
  active?: boolean
  positioned?: boolean
  top?: number
}) {
  const item = useDragLayer((monitor) => monitor.isDragging() && monitor.getItemType() === RAIL_ITEM ? monitor.getItem<RailDrag>() : null)
  const { kind, id } = target
  const instruction = useCallback((drag: RailDrag): RailInstruction => ({ operation: "append", source: drag.entity, target: kind === "root" ? { kind, id: "root" } : { kind, id } }), [kind, id])
  const valid = !!item && item.owner === dnd.owner && railInstructionIsAvailable(dnd.latest.current.getState(), instruction(item))
  const [{ over }, drop] = useDrop<RailDrag, RailDrop, { over: boolean }>(() => ({
    accept: RAIL_ITEM,
    canDrop: (drag) => drag.owner === dnd.owner && railInstructionIsAvailable(dnd.latest.current.getState(), instruction(drag)),
    drop: (drag, monitor) => monitor.didDrop() ? undefined : { instruction: instruction(drag) },
    collect: (monitor) => ({ over: monitor.isOver({ shallow: true }) && monitor.canDrop() }),
  }), [dnd, instruction])
  const setNodeRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    return dnd.registerDropBinder((connected) => {
      drop(connected ? node : null)
    })
  }, [dnd, drop])
  useLayoutEffect(() => { if (over && item) dnd.updatePreview(instruction(item)) }, [dnd, over, item, instruction])
  return <div ref={setNodeRef} data-testid={testId} aria-hidden="true"
    style={positioned && top !== undefined ? { top: `${top}px` } : undefined}
    className={`${positioned ? "absolute left-0" : "relative -mt-2"} z-20 w-full shrink-0 ${valid && (over || active) ? "h-10" : "h-0"}`}>
    {valid && <span className={`absolute left-1/2 h-2 w-12 -translate-x-1/2 ${kind === "root" ? "-top-1" : "-top-2"}`} />}
    {valid && (over || active) && <span data-slot="community-server-rail-end-region" className="pointer-events-none absolute inset-x-1 inset-y-0 rounded-[12px] border-2 border-dashed border-primary bg-primary/5" />}
  </div>
}

export function RailFolderGapDropTarget({ dnd, folderId, operation, testId }: { dnd: RailDndController; folderId: string; operation: "reorder-before" | "reorder-after"; testId: string }) {
  const instruction = useCallback((drag: RailDrag): RailInstruction => ({ operation, source: drag.entity, target: { kind: "folder", id: folderId } }), [folderId, operation])
  const [{ over, item }, drop] = useDrop<RailDrag, RailDrop, { over: boolean; item: RailDrag | null }>(() => ({
    accept: RAIL_ITEM,
    canDrop: (drag) => drag.owner === dnd.owner && railInstructionIsAvailable(dnd.latest.current.getState(), instruction(drag)),
    drop: (drag, monitor) => monitor.didDrop() ? undefined : { instruction: instruction(drag) },
    collect: (monitor) => ({ over: monitor.isOver({ shallow: true }) && monitor.canDrop(), item: monitor.getItem() }),
  }), [dnd, instruction])
  const valid = !!item && item.owner === dnd.owner && railInstructionIsAvailable(dnd.latest.current.getState(), instruction(item))
  useLayoutEffect(() => { if (over && item) dnd.updatePreview(instruction(item)) }, [dnd, over, item, instruction])
  if (!valid) return null
  return <div ref={(node) => { drop(node) }} data-testid={testId} aria-hidden="true" className={`absolute inset-x-0 z-10 h-2 ${operation === "reorder-before" ? "-top-2" : "-bottom-2"}`} />
}
