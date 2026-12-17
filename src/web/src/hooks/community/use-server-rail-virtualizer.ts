"use client"

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type RefObject,
  type TransitionEvent,
} from "react"
import { defaultRangeExtractor, useVirtualizer, type Range, type Virtualizer } from "@tanstack/react-virtual"
import type { RailEntity, RailState } from "@/lib/community/navigation/server-rail-model"
import {
  RAIL_END_DROP_ACTIVE_HEIGHT,
  RAIL_ICON_SIZE,
  RAIL_ITEM_GAP,
  RAIL_VIEWPORT_PADDING_Y,
  RAIL_VIRTUALIZER_INITIAL_RECT,
  RAIL_VIRTUALIZER_OVERSCAN,
  buildPinnedRailIndices,
  computeRailAutoScrollTop,
  estimateRailEntryHeight,
  isRailMegaFolder,
  parseRailFocusEntity,
  railLayoutMeasureKey,
  resolveRailEntityEntryIndex,
  resolveRailEntityLayout,
  type RailLayoutOptions,
} from "@/lib/community/navigation/server-rail-layout"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  observeCommunityVirtualizerRect,
  useDeferredVirtualizerScrollElement,
} from "./virtualizer-react-options"

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect
const FOLDER_MOTION_MS = 260

export type RailOverlayKind = "menu" | "confirm"

export type RailPinnedEntities = {
  dragSource: RailEntity | null
  returningEntity: RailEntity | null
  pendingFocusEntity: RailEntity | null
  activeServerId: string | null
  focusedEntity: RailEntity | null
  pinnedOverlayServerIds: readonly string[]
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches
}

function canAnimateFolderCollapse(): boolean {
  return typeof ResizeObserver !== "undefined" && !prefersReducedMotion()
}

function useIsomorphicVirtualizerOrderMeasure<
  TScrollElement extends Element,
  TItemElement extends Element,
>(
  virtualizer: Virtualizer<TScrollElement, TItemElement>,
  orderKey: string,
): void {
  const prevOrderKeyRef = useRef<string | null>(null)
  useIsomorphicLayoutEffect(() => {
    if (prevOrderKeyRef.current !== null && prevOrderKeyRef.current !== orderKey) {
      virtualizer.measure()
    }
    prevOrderKeyRef.current = orderKey
  }, [orderKey, virtualizer])
}

export function useServerRailVirtualizer({
  scrollRef,
  itemsRef,
  entries,
  renderState,
  serverIds,
  activeServerId,
  isServerView,
  dragSource,
  returningEntity,
  pendingFocusEntity,
  activeEndDropFolderId,
  rootEndActive,
  accountKey,
}: {
  scrollRef: RefObject<HTMLDivElement | null>
  itemsRef: RefObject<HTMLDivElement | null>
  entries: readonly RailEntity[]
  renderState: RailState
  serverIds: ReadonlySet<string>
  activeServerId: string
  isServerView: boolean
  dragSource: RailEntity | null
  returningEntity: RailEntity | null
  pendingFocusEntity: RailEntity | null
  activeEndDropFolderId: string | null
  rootEndActive: boolean
  accountKey: string
}) {
  const draggingFolderId = dragSource?.kind === "folder" ? dragSource.id : null

  const [closingState, setClosingState] = useState<{
    accountKey: string
    ids: ReadonlySet<string>
  }>(() => ({ accountKey, ids: new Set() }))
  const [retainedNormalState, setRetainedNormalState] = useState<{
    accountKey: string
    ids: ReadonlySet<string>
  }>(() => ({ accountKey, ids: new Set() }))
  const closingTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const [folderMotionActive, setFolderMotionActive] = useState(false)
  const folderMotionTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clearFolderMotionTimer = useCallback(() => {
    if (folderMotionTimerRef.current !== null) {
      clearTimeout(folderMotionTimerRef.current)
      folderMotionTimerRef.current = null
    }
  }, [])

  const triggerFolderMotion = useCallback(() => {
    if (!canAnimateFolderCollapse()) return
    clearFolderMotionTimer()
    setFolderMotionActive(true)
    folderMotionTimerRef.current = setTimeout(() => {
      folderMotionTimerRef.current = null
      setFolderMotionActive(false)
    }, FOLDER_MOTION_MS)
  }, [clearFolderMotionTimer])

  const retainNormalFolder = useCallback((folderId: string, childCount: number) => {
    if (childCount > 0 && !isRailMegaFolder(childCount)) {
      setRetainedNormalState((current) => {
        const base = current.accountKey === accountKey ? current.ids : new Set<string>()
        if (base.has(folderId)) {
          return current.accountKey === accountKey ? current : { accountKey, ids: base }
        }
        const next = new Set(base)
        next.add(folderId)
        return { accountKey, ids: next }
      })
    }
  }, [accountKey])

  const clearClosingTimer = useCallback((folderId: string) => {
    const timer = closingTimersRef.current.get(folderId)
    if (timer !== undefined) {
      clearTimeout(timer)
      closingTimersRef.current.delete(folderId)
    }
  }, [])

  const finishFolderCollapse = useCallback((folderId: string) => {
    clearClosingTimer(folderId)
    setClosingState((current) => {
      if (!current.ids.has(folderId)) return current
      const next = new Set(current.ids)
      next.delete(folderId)
      return { accountKey: current.accountKey, ids: next }
    })
  }, [clearClosingTimer])

  const beginFolderExpand = useCallback((folderId: string, childCount: number) => {
    finishFolderCollapse(folderId)
    retainNormalFolder(folderId, childCount)
    if (childCount > 0 && !isRailMegaFolder(childCount)) {
      triggerFolderMotion()
    }
  }, [finishFolderCollapse, retainNormalFolder, triggerFolderMotion])

  const beginFolderCollapse = useCallback((folderId: string, childCount: number) => {
    retainNormalFolder(folderId, childCount)
    if (
      !canAnimateFolderCollapse()
      || childCount === 0
      || isRailMegaFolder(childCount)
    ) {
      finishFolderCollapse(folderId)
      return
    }
    triggerFolderMotion()
    clearClosingTimer(folderId)
    setClosingState((current) => {
      const base = current.accountKey === accountKey ? current.ids : new Set<string>()
      if (base.has(folderId)) return current.accountKey === accountKey ? current : { accountKey, ids: base }
      const next = new Set(base)
      next.add(folderId)
      return { accountKey, ids: next }
    })
    const timer = setTimeout(() => {
      closingTimersRef.current.delete(folderId)
      setClosingState((current) => {
        if (!current.ids.has(folderId)) return current
        const next = new Set(current.ids)
        next.delete(folderId)
        return { accountKey: current.accountKey, ids: next }
      })
    }, FOLDER_MOTION_MS)
    closingTimersRef.current.set(folderId, timer)
  }, [accountKey, clearClosingTimer, finishFolderCollapse, retainNormalFolder, triggerFolderMotion])

  const handleFolderGridTransitionEnd = useCallback(
    (folderId: string, event: TransitionEvent<HTMLDivElement>) => {
      if (event.target !== event.currentTarget) return
      if (event.propertyName !== "grid-template-rows") return
      finishFolderCollapse(folderId)
    },
    [finishFolderCollapse],
  )

  useEffect(() => {
    if (draggingFolderId) clearClosingTimer(draggingFolderId)
  }, [clearClosingTimer, draggingFolderId])

  useEffect(() => {
    if (dragSource !== null) {
      clearFolderMotionTimer()
      setFolderMotionActive(false)
    }
  }, [clearFolderMotionTimer, dragSource])

  useEffect(() => {
    const timers = closingTimersRef.current
    return () => {
      clearFolderMotionTimer()
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    }
  }, [accountKey, clearFolderMotionTimer])

  const closingFolderIds = useMemo<ReadonlySet<string>>(() => {
    if (closingState.accountKey !== accountKey || closingState.ids.size === 0) {
      return new Set()
    }
    let filtered: Set<string> | null = null
    for (const id of closingState.ids) {
      const childCount = renderState.folders[id]?.length ?? 0
      const invalid =
        renderState.expanded.includes(id)
        || id === draggingFolderId
        || childCount === 0
        || isRailMegaFolder(childCount)
      if (invalid) {
        filtered ??= new Set(closingState.ids)
        filtered.delete(id)
      }
    }
    return filtered ?? closingState.ids
  }, [accountKey, closingState, draggingFolderId, renderState.expanded, renderState.folders])

  const retainedNormalFolderIds = useMemo<ReadonlySet<string>>(() => {
    if (retainedNormalState.accountKey !== accountKey || retainedNormalState.ids.size === 0) {
      return new Set()
    }
    let filtered: Set<string> | null = null
    for (const id of retainedNormalState.ids) {
      const childCount = renderState.folders[id]?.length ?? 0
      if (childCount === 0 || isRailMegaFolder(childCount)) {
        filtered ??= new Set(retainedNormalState.ids)
        filtered.delete(id)
      }
    }
    return filtered ?? retainedNormalState.ids
  }, [accountKey, renderState.folders, retainedNormalState])

  const [focusedState, setFocusedState] = useState<{
    accountKey: string
    entity: RailEntity | null
  }>(() => ({ accountKey, entity: null }))
  const focusedEntity = focusedState.accountKey === accountKey ? focusedState.entity : null

  const onItemsFocusCapture = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const target = event.target instanceof HTMLElement ? event.target : null
    const host = target?.closest<HTMLElement>("[data-rail-focus-entity]")
    const parsed = parseRailFocusEntity(host?.dataset.railFocusEntity)
    setFocusedState((current) => {
      if (
        current.accountKey === accountKey
        && current.entity?.kind === parsed?.kind
        && current.entity?.id === parsed?.id
      ) {
        return current
      }
      return { accountKey, entity: parsed }
    })
  }, [accountKey])

  const onItemsBlurCapture = useCallback((event: FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget instanceof Node ? event.relatedTarget : null
    if (nextTarget && itemsRef.current?.contains(nextTarget)) return
    setFocusedState((current) =>
      current.accountKey === accountKey && current.entity === null
        ? current
        : { accountKey, entity: null },
    )
  }, [accountKey, itemsRef])

  const layoutOptions = useMemo<RailLayoutOptions>(() => ({
    activeEndDropFolderId,
    draggingFolderId,
  }), [activeEndDropFolderId, draggingFolderId])

  const latestLayoutRef = useRef({ accountKey, entries, renderState, layoutOptions })
  useIsomorphicLayoutEffect(() => {
    latestLayoutRef.current = { accountKey, entries, renderState, layoutOptions }
  }, [accountKey, entries, layoutOptions, renderState])

  const overlayStateRef = useRef<{
    accountKey: string
    entries: Map<string, { menu: boolean; confirm: boolean }>
  }>({ accountKey, entries: new Map() })
  const [overlayState, setOverlayState] = useState<{
    accountKey: string
    ids: readonly string[]
  }>(() => ({ accountKey, ids: [] }))

  const onServerOverlayOpenChange = useCallback(
    (serverId: string, kind: RailOverlayKind, open: boolean) => {
      const currentAccountKey = latestLayoutRef.current.accountKey
      if (overlayStateRef.current.accountKey !== currentAccountKey) {
        overlayStateRef.current = { accountKey: currentAccountKey, entries: new Map() }
      }
      const map = overlayStateRef.current.entries
      const prev = map.get(serverId) ?? { menu: false, confirm: false }
      if (prev[kind] === open) return
      const nextEntry = { ...prev, [kind]: open }
      if (!nextEntry.menu && !nextEntry.confirm) {
        map.delete(serverId)
      } else {
        map.set(serverId, nextEntry)
      }
      const nextIds = [...map.keys()].sort()
      setOverlayState((current) =>
        current.accountKey === currentAccountKey
        && current.ids.length === nextIds.length
        && current.ids.every((id, index) => id === nextIds[index])
          ? current
          : { accountKey: currentAccountKey, ids: nextIds },
      )
    },
    [],
  )

  const pinnedOverlayServerIds = useMemo(
    () => (overlayState.accountKey === accountKey ? overlayState.ids.filter((id) => serverIds.has(id)) : []),
    [accountKey, overlayState, serverIds],
  )

  useEffect(() => {
    const map = overlayStateRef.current.entries
    for (const id of [...map.keys()]) {
      if (!serverIds.has(id)) map.delete(id)
    }
  }, [serverIds])

  const pinnedEntities = useMemo<RailPinnedEntities>(() => ({
    dragSource,
    returningEntity,
    pendingFocusEntity,
    activeServerId: isServerView && activeServerId ? activeServerId : null,
    focusedEntity,
    pinnedOverlayServerIds,
  }), [
    activeServerId,
    dragSource,
    focusedEntity,
    isServerView,
    pendingFocusEntity,
    pinnedOverlayServerIds,
    returningEntity,
  ])

  const pinnedOuterIndices = useMemo(() => {
    const indices: number[] = []
    const pushEntity = (entity: RailEntity | null) => {
      if (!entity) return
      const index = resolveRailEntityEntryIndex(entries, renderState, entity)
      if (index >= 0) indices.push(index)
    }
    pushEntity(pinnedEntities.dragSource)
    pushEntity(pinnedEntities.returningEntity)
    pushEntity(pinnedEntities.pendingFocusEntity)
    if (pinnedEntities.activeServerId) {
      pushEntity({ kind: "server", id: pinnedEntities.activeServerId })
    }
    pushEntity(pinnedEntities.focusedEntity)
    for (const serverId of pinnedEntities.pinnedOverlayServerIds) {
      pushEntity({ kind: "server", id: serverId })
    }
    return indices
  }, [entries, pinnedEntities, renderState])

  const getItemKey = useCallback(
    (index: number) => {
      const entry = entries[index]
      return entry ? `${entry.kind}:${entry.id}` : index
    },
    [entries],
  )

  const estimateSize = useCallback(
    (index: number) => {
      const entry = entries[index]
      return entry ? estimateRailEntryHeight(entry, renderState, layoutOptions) : RAIL_ICON_SIZE
    },
    [entries, layoutOptions, renderState],
  )

  const measureElement = useCallback(
    (
      element: HTMLDivElement,
      _entry: ResizeObserverEntry | undefined,
      instance: Virtualizer<HTMLDivElement, HTMLDivElement>,
    ) => {
      const index = Number(element.getAttribute(instance.options.indexAttribute))
      const snapshot = latestLayoutRef.current
      const item = Number.isFinite(index) ? snapshot.entries[index] : undefined
      return item
        ? estimateRailEntryHeight(item, snapshot.renderState, snapshot.layoutOptions)
        : RAIL_ICON_SIZE
    },
    [],
  )

  const rangeExtractor = useCallback(
    (range: Range) => buildPinnedRailIndices(defaultRangeExtractor(range), range.count, pinnedOuterIndices),
    [pinnedOuterIndices],
  )

  const orderKey = useMemo(
    () => railLayoutMeasureKey(entries, renderState, layoutOptions),
    [entries, layoutOptions, renderState],
  )

  const getScrollElement = useDeferredVirtualizerScrollElement(scrollRef)

  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    enabled: entries.length > 0,
    count: entries.length,
    getScrollElement,
    getItemKey,
    estimateSize,
    gap: RAIL_ITEM_GAP,
    scrollMargin: RAIL_VIEWPORT_PADDING_Y,
    paddingEnd: rootEndActive ? RAIL_END_DROP_ACTIVE_HEIGHT : 0,
    overscan: RAIL_VIRTUALIZER_OVERSCAN,
    initialRect: RAIL_VIRTUALIZER_INITIAL_RECT,
    rangeExtractor,
    measureElement,
    observeElementRect: observeCommunityVirtualizerRect,
  })

  useIsomorphicVirtualizerOrderMeasure(virtualizer, orderKey)

  const bindContainer = useCallback((node: HTMLDivElement | null) => {
    itemsRef.current = node
    virtualizer.containerRef(node)
  }, [itemsRef, virtualizer])

  const measureItem = useCallback((node: HTMLDivElement | null) => {
    virtualizer.measureElement(node)
  }, [virtualizer])

  const lastAutoScrolledActiveRef = useRef<string | null>(null)
  useIsomorphicLayoutEffect(() => {
    if (!isServerView || !activeServerId) {
      lastAutoScrolledActiveRef.current = null
      return
    }
    const targetKey = `${accountKey}:${activeServerId}`
    if (lastAutoScrolledActiveRef.current === targetKey) return
    const scrollEl = scrollRef.current
    if (!scrollEl) return
    const layout = resolveRailEntityLayout(
      entries,
      renderState,
      { kind: "server", id: activeServerId },
      layoutOptions,
    )
    if (!layout) return

    const tryAutoScroll = (): boolean => {
      if (lastAutoScrolledActiveRef.current === targetKey) return true
      if (scrollEl.clientHeight <= 0) return false
      lastAutoScrolledActiveRef.current = targetKey
      const nextScrollTop = computeRailAutoScrollTop({
        itemTop: layout.top,
        itemBottom: layout.bottom,
        scrollTop: scrollEl.scrollTop,
        clientHeight: scrollEl.clientHeight,
        viewportPaddingY: RAIL_VIEWPORT_PADDING_Y,
      })
      if (nextScrollTop !== null && nextScrollTop !== scrollEl.scrollTop) {
        scrollEl.scrollTop = nextScrollTop
      }
      return true
    }

    if (tryAutoScroll()) return

    let observer: ResizeObserver | null = null
    const cleanup = () => {
      observer?.disconnect()
      observer = null
      window.removeEventListener("resize", onResize)
    }
    const onResize = () => {
      if (tryAutoScroll()) cleanup()
    }
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(onResize)
      observer.observe(scrollEl)
    }
    window.addEventListener("resize", onResize, { passive: true })
    return cleanup
  }, [accountKey, activeServerId, entries, isServerView, layoutOptions, renderState, scrollRef])

  const activeEntityOffset = useMemo(() => {
    if (!isServerView || !activeServerId) return -1
    return (
      resolveRailEntityLayout(
        entries,
        renderState,
        { kind: "server", id: activeServerId },
        layoutOptions,
      )?.top ?? -1
    )
  }, [activeServerId, entries, isServerView, layoutOptions, renderState])

  const virtualItems = virtualizer.getVirtualItems()
  const totalSize = virtualizer.getTotalSize()
  const resolvedScrollMargin = virtualizer.options.scrollMargin

  return {
    virtualItems,
    totalSize,
    resolvedScrollMargin,
    bindContainer,
    measureItem,
    closingFolderIds,
    retainedNormalFolderIds,
    folderMotionActive,
    beginFolderExpand,
    beginFolderCollapse,
    handleFolderGridTransitionEnd,
    pinnedEntities,
    onItemsFocusCapture,
    onItemsBlurCapture,
    onServerOverlayOpenChange,
    activeEntityOffset,
  }
}

export function useRailMegaFolderVirtualizer({
  scrollRef,
  scrollMargin,
  childServerIds,
  pinnedEntities,
  endDropActive,
}: {
  scrollRef: RefObject<HTMLDivElement | null>
  scrollMargin: number
  childServerIds: readonly string[]
  pinnedEntities: RailPinnedEntities
  endDropActive: boolean
}) {
  const pinnedChildIndices = useMemo(() => {
    const indices: number[] = []
    const pushServerId = (serverId: string | null | undefined) => {
      if (!serverId) return
      const index = childServerIds.indexOf(serverId)
      if (index >= 0) indices.push(index)
    }
    if (pinnedEntities.dragSource?.kind === "server") pushServerId(pinnedEntities.dragSource.id)
    if (pinnedEntities.returningEntity?.kind === "server") pushServerId(pinnedEntities.returningEntity.id)
    if (pinnedEntities.pendingFocusEntity?.kind === "server") pushServerId(pinnedEntities.pendingFocusEntity.id)
    pushServerId(pinnedEntities.activeServerId)
    if (pinnedEntities.focusedEntity?.kind === "server") pushServerId(pinnedEntities.focusedEntity.id)
    for (const serverId of pinnedEntities.pinnedOverlayServerIds) {
      pushServerId(serverId)
    }
    return indices
  }, [childServerIds, pinnedEntities])

  const getItemKey = useCallback(
    (index: number) => childServerIds[index] ?? index,
    [childServerIds],
  )

  const estimateSize = useCallback(() => RAIL_ICON_SIZE, [])
  const measureElement = useCallback(() => RAIL_ICON_SIZE, [])

  const rangeExtractor = useCallback(
    (range: Range) => buildPinnedRailIndices(defaultRangeExtractor(range), range.count, pinnedChildIndices),
    [pinnedChildIndices],
  )

  const orderKey = useMemo(
    () => `${scrollMargin}:${endDropActive ? 1 : 0}:${childServerIds.join(",")}`,
    [childServerIds, endDropActive, scrollMargin],
  )

  const getScrollElement = useDeferredVirtualizerScrollElement(scrollRef)

  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const virtualizer = useVirtualizer<HTMLDivElement, HTMLDivElement>({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    enabled: childServerIds.length > 0,
    count: childServerIds.length,
    getScrollElement,
    getItemKey,
    estimateSize,
    gap: RAIL_ITEM_GAP,
    scrollMargin,
    paddingEnd: endDropActive ? RAIL_END_DROP_ACTIVE_HEIGHT : 0,
    overscan: RAIL_VIRTUALIZER_OVERSCAN,
    initialRect: RAIL_VIRTUALIZER_INITIAL_RECT,
    rangeExtractor,
    measureElement,
    observeElementRect: observeCommunityVirtualizerRect,
  })

  useIsomorphicVirtualizerOrderMeasure(virtualizer, orderKey)

  const bindContainer = useCallback((node: HTMLDivElement | null) => {
    virtualizer.containerRef(node)
  }, [virtualizer])

  const measureItem = useCallback((node: HTMLDivElement | null) => {
    virtualizer.measureElement(node)
  }, [virtualizer])

  return {
    virtualItems: virtualizer.getVirtualItems(),
    totalSize: virtualizer.getTotalSize(),
    resolvedScrollMargin: virtualizer.options.scrollMargin,
    bindContainer,
    measureItem,
  }
}
