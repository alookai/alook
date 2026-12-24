"use client"

import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react"
import type { MessageRequest } from "@/lib/community/messages/message-position"
import {
  MESSAGE_ID_SELECTOR,
  MESSAGE_LIST_CONTENT_SELECTOR,
  MESSAGE_ROWS_SELECTOR,
  findMessageRowsContainer,
  rowMessageBody,
} from "@/lib/community/navigation/conversation-dom-contract"

const PREFETCH_VIEWPORT_MULTIPLIER = 2.25
const USER_DRAG_INTENT_THRESHOLD_PX = 4

type PageDirection = "older" | "newer"

type PendingEvictionCheck = {
  direction: PageDirection
  beforeWindow: object | undefined
  beforeHeadKey: string | null
  beforeTailKey: string | null
  beforeEdgeDist: number
  beforeAtCapacity: boolean
  hasRequest: boolean
  settled: boolean
  settledWindow: object | undefined
  windowAtSettle: object | undefined
}

type BidirectionalWindowGate = {
  resetKey: object | null | undefined
  fenced: { older: boolean; newer: boolean }
  userIntent: PageDirection | null
  pending: PendingEvictionCheck | null
  lastScrollTop: number
  lastScrollHeight: number
  hasObservedScroll: boolean
  listenersRefCount: number
  triggers: { older: (() => void) | null; newer: (() => void) | null }
  detachListeners: (() => void) | null
}

const gateByRoot = new WeakMap<HTMLDivElement, BidirectionalWindowGate>()
const gateByRef = new WeakMap<RefObject<HTMLDivElement | null>, BidirectionalWindowGate>()

function createWindowGate(): BidirectionalWindowGate {
  return {
    resetKey: undefined,
    fenced: { older: false, newer: false },
    userIntent: null,
    pending: null,
    lastScrollTop: 0,
    lastScrollHeight: 0,
    hasObservedScroll: false,
    listenersRefCount: 0,
    triggers: { older: null, newer: null },
    detachListeners: null,
  }
}

function getWindowGate(
  root: HTMLDivElement | null,
  scrollRef: RefObject<HTMLDivElement | null>,
): BidirectionalWindowGate {
  if (root) {
    let gate = gateByRoot.get(root)
    if (!gate) {
      gate = gateByRef.get(scrollRef) ?? createWindowGate()
      gateByRoot.set(root, gate)
      gateByRef.set(scrollRef, gate)
    }
    return gate
  }
  let gate = gateByRef.get(scrollRef)
  if (!gate) {
    gate = createWindowGate()
    gateByRef.set(scrollRef, gate)
  }
  return gate
}

function resetGateFences(gate: BidirectionalWindowGate, resetScroll = false): void {
  gate.fenced.older = false
  gate.fenced.newer = false
  gate.userIntent = null
  if (resetScroll) {
    gate.pending = null
    gate.hasObservedScroll = false
  }
}

function edgeDistance(root: HTMLDivElement | null, direction: PageDirection): number {
  if (!root || root.clientHeight <= 0) return 0
  if (direction === "older") return Math.max(0, root.scrollTop)
  return Math.max(0, root.scrollHeight - root.clientHeight - root.scrollTop)
}

function isWithinPrefetchDistance(
  root: HTMLDivElement | null,
  direction: PageDirection,
  boundLookahead: boolean,
): boolean {
  if (!root || root.clientHeight <= 0) return false
  const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight)
  let lookaheadPx = root.clientHeight * PREFETCH_VIEWPORT_MULTIPLIER
  if (boundLookahead) {
    if (maxScroll <= 1) return false
    lookaheadPx = Math.min(lookaheadPx, Math.max(0, maxScroll / 2 - 1))
  }
  if (direction === "older") return root.scrollTop <= lookaheadPx
  const distanceToEnd = Math.max(0, maxScroll - root.scrollTop)
  return distanceToEnd <= lookaheadPx
}

function evaluatePendingEviction(
  gate: BidirectionalWindowGate,
  pending: PendingEvictionCheck,
  root: HTMLDivElement | null,
  headPageKey: string | null | undefined,
  tailPageKey: string | null | undefined,
): void {
  gate.pending = null
  const direction = pending.direction
  const hasBoundaryKey = direction === "older"
    ? (pending.beforeHeadKey !== null && headPageKey != null)
    : (pending.beforeTailKey !== null && tailPageKey != null)
  const evictedOpposite = hasBoundaryKey
    ? (direction === "older" ? headPageKey !== pending.beforeHeadKey : tailPageKey !== pending.beforeTailKey)
    : pending.beforeAtCapacity
  if (evictedOpposite) {
    const opposite: PageDirection = direction === "older" ? "newer" : "older"
    gate.fenced[opposite] = true
    if (gate.userIntent === opposite) gate.userIntent = null
    const afterEdgeDist = edgeDistance(root, direction)
    const nonScrollable = !root || root.clientHeight <= 0 || root.scrollHeight <= root.clientHeight + 1
    if (nonScrollable || afterEdgeDist <= pending.beforeEdgeDist + 1) {
      gate.fenced[direction] = true
    }
  }
  if (root) {
    gate.lastScrollTop = root.scrollTop
    gate.lastScrollHeight = root.scrollHeight
    gate.hasObservedScroll = true
  }
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  return target instanceof Element
    && target.closest('input, textarea, select, [contenteditable], [role="textbox"]') !== null
}

function attachGateUserIntentListeners(root: HTMLDivElement, gate: BidirectionalWindowGate): () => void {
  if (typeof root.addEventListener !== "function") return () => {}
  let touchStartY: number | null = null
  let touchFired = false
  const pointerStarts = new Map<number, { startY: number; fired: boolean }>()

  const onUserDirection = (dir: PageDirection) => {
    gate.fenced[dir] = false
    gate.userIntent = dir
    const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight)
    const clamped = maxScroll <= 1
      || (dir === "older" ? root.scrollTop <= 1 : maxScroll - root.scrollTop <= 1)
    if (clamped) gate.triggers[dir]?.()
  }

  const onWheel = (ev: WheelEvent) => {
    if (ev.defaultPrevented || ev.deltaY === 0) return
    onUserDirection(ev.deltaY < 0 ? "older" : "newer")
  }

  const onTouchStart = (ev: TouchEvent) => {
    touchStartY = ev.touches[0]?.clientY ?? null
    touchFired = false
  }

  const onTouchMove = (ev: TouchEvent) => {
    if (touchStartY === null || touchFired) return
    const y = ev.touches[0]?.clientY
    if (y === undefined) return
    const dy = y - touchStartY
    if (Math.abs(dy) < USER_DRAG_INTENT_THRESHOLD_PX) return
    touchFired = true
    onUserDirection(dy > 0 ? "older" : "newer")
  }

  const onTouchEnd = () => {
    touchStartY = null
    touchFired = false
  }

  const onPointerDown = (ev: PointerEvent) => {
    if (ev.pointerType !== "touch" && ev.pointerType !== "pen") return
    pointerStarts.set(ev.pointerId, { startY: ev.clientY, fired: false })
  }

  const onPointerMove = (ev: PointerEvent) => {
    const entry = pointerStarts.get(ev.pointerId)
    if (!entry || entry.fired) return
    const dy = ev.clientY - entry.startY
    if (Math.abs(dy) < USER_DRAG_INTENT_THRESHOLD_PX) return
    entry.fired = true
    onUserDirection(dy > 0 ? "older" : "newer")
  }

  const onPointerUp = (ev: PointerEvent) => {
    pointerStarts.delete(ev.pointerId)
  }

  const onKeyDown = (ev: KeyboardEvent) => {
    if (ev.defaultPrevented || isEditableKeyboardTarget(ev.target)) return
    if (ev.key === "ArrowUp" || ev.key === "PageUp" || ev.key === "Home" || (ev.key === " " && ev.shiftKey)) {
      onUserDirection("older")
    } else if (ev.key === "ArrowDown" || ev.key === "PageDown" || ev.key === "End" || (ev.key === " " && !ev.shiftKey)) {
      onUserDirection("newer")
    }
  }

  root.addEventListener("wheel", onWheel, { passive: true })
  root.addEventListener("touchstart", onTouchStart, { passive: true })
  root.addEventListener("touchmove", onTouchMove, { passive: true })
  root.addEventListener("touchend", onTouchEnd, { passive: true })
  root.addEventListener("touchcancel", onTouchEnd, { passive: true })
  root.addEventListener("pointerdown", onPointerDown, { passive: true })
  root.ownerDocument?.addEventListener("pointermove", onPointerMove, { passive: true })
  root.ownerDocument?.addEventListener("pointerup", onPointerUp, { passive: true })
  root.ownerDocument?.addEventListener("pointercancel", onPointerUp, { passive: true })
  root.addEventListener("keydown", onKeyDown)

  return () => {
    root.removeEventListener("wheel", onWheel)
    root.removeEventListener("touchstart", onTouchStart)
    root.removeEventListener("touchmove", onTouchMove)
    root.removeEventListener("touchend", onTouchEnd)
    root.removeEventListener("touchcancel", onTouchEnd)
    root.removeEventListener("pointerdown", onPointerDown)
    root.ownerDocument?.removeEventListener("pointermove", onPointerMove)
    root.ownerDocument?.removeEventListener("pointerup", onPointerUp)
    root.ownerDocument?.removeEventListener("pointercancel", onPointerUp)
    root.removeEventListener("keydown", onKeyDown)
    pointerStarts.clear()
  }
}

function hasUnsettledVirtualJump(root: HTMLDivElement): boolean {
  const rowsContainer = findMessageRowsContainer(root)
  if (rowsContainer && rowsContainer.children.length > 0) {
    const viewport = root.getBoundingClientRect()
    if (viewport.height <= 0) return false
    let foundAny = false
    for (let i = 0; i < rowsContainer.children.length; i += 1) {
      const child = rowsContainer.children[i] as HTMLElement
      const body = child.hasAttribute("data-msg-id") ? child : rowMessageBody(child)
      if (!body) continue
      foundAny = true
      const rect = body.getBoundingClientRect()
      if (rect.height > 0 && rect.bottom > viewport.top + 1 && rect.top < viewport.bottom - 1) {
        return false
      }
    }
    return foundAny
  }
  const rows = root.querySelectorAll<HTMLElement>(MESSAGE_ID_SELECTOR)
  if (rows.length === 0) return false
  const viewport = root.getBoundingClientRect()
  if (viewport.height <= 0) return false
  for (const row of rows) {
    const rect = row.getBoundingClientRect()
    if (rect.height > 0 && rect.bottom > viewport.top + 1 && rect.top < viewport.bottom - 1) {
      return false
    }
  }
  return true
}

export function useNeighborhoodPageTrigger({
  scrollRef,
  count,
  enabled = true,
  hasMore,
  oppositeHasMore,
  oppositeCursor,
  atWindowCapacity,
  headPageKey,
  tailPageKey,
  resetKey,
  isFetching,
  isError,
  onBeforeLoad,
  onLoad,
  direction,
  requestKey,
  cursor,
  windowKey,
  fillViewport,
}: {
  scrollRef: RefObject<HTMLDivElement | null>
  count: number
  enabled?: boolean
  hasMore?: boolean
  oppositeHasMore?: boolean
  oppositeCursor?: string | null
  atWindowCapacity?: boolean
  headPageKey?: string | null
  tailPageKey?: string | null
  resetKey?: object | null
  isFetching?: boolean
  isError?: boolean
  onBeforeLoad?: (fillingViewport?: boolean) => void | false | ((request: MessageRequest | void) => void)
  onLoad?: () => MessageRequest | void
  direction: PageDirection
  requestKey?: object
  cursor?: string | null
  windowKey?: object
  fillViewport?: { window: object; load: () => MessageRequest; cursor?: string | null }
}) {
  const fillWindow = fillViewport?.window
  const fillLoad = fillViewport?.load
  const fillCursor = fillViewport?.cursor
  const boundLookahead = Boolean(oppositeCursor || oppositeHasMore || atWindowCapacity)
  const attempted = useRef<{
    count: number
    cursor: string | null
    window?: object
    legacy: boolean
    pending: boolean
  } | null>(null)
  const latestCommitRef = useRef<{
    windowKey: object | undefined
    headPageKey: string | null | undefined
    tailPageKey: string | null | undefined
  }>({ windowKey, headPageKey, tailPageKey })

  useLayoutEffect(() => {
    latestCommitRef.current = { windowKey, headPageKey, tailPageKey }
    const root = scrollRef.current
    const gate = getWindowGate(root, scrollRef)
    if (resetKey !== undefined && gate.resetKey !== resetKey) {
      gate.resetKey = resetKey
      resetGateFences(gate, true)
    }
    if (!atWindowCapacity) {
      resetGateFences(gate, false)
    }
    const pending = gate.pending
    if (pending && pending.direction === direction && windowKey !== undefined) {
      const readyToEvaluate = pending.hasRequest
        ? pending.settled && (
          windowKey === pending.settledWindow
          || (pending.windowAtSettle !== undefined && windowKey !== pending.windowAtSettle)
        )
        : !isFetching && windowKey !== pending.beforeWindow
      if (readyToEvaluate) {
        evaluatePendingEviction(gate, pending, root, headPageKey, tailPageKey)
      }
    }
  }, [atWindowCapacity, direction, headPageKey, isFetching, resetKey, scrollRef, tailPageKey, windowKey])

  const load = useCallback((retry = false, shouldDeferBeforeLoad?: () => boolean): "deferred" | void => {
    const root = scrollRef.current
    const gate = getWindowGate(root, scrollRef)
    const filling = Boolean(
      fillWindow && fillLoad && root && root.clientHeight > 0 && root.scrollHeight <= root.clientHeight + 1,
    )
    const edgeCursor = cursor ?? null
    const nearEdge = !filling && enabled && Boolean(edgeCursor)
      && isWithinPrefetchDistance(root, direction, boundLookahead)
    const olderOverflowing = direction === "older"
      && !filling
      && Boolean(edgeCursor)
      && root !== null
      && root.clientHeight > 0
      && root.scrollHeight > root.clientHeight + 1
    const parkedAtTailWithoutOlderIntent = olderOverflowing
      && (root.scrollHeight - root.clientHeight - root.scrollTop) <= 24
      && gate.userIntent !== "older"
    const shouldLoad = filling || (
      enabled
      && !parkedAtTailWithoutOlderIntent
      && (olderOverflowing ? nearEdge : (Boolean(hasMore) || nearEdge))
    )
    const loadPage = filling ? fillLoad : onLoad
    const requestWindow = filling ? fillWindow : (edgeCursor ? (windowKey ?? requestKey) : requestKey)
    const activeCursor = filling ? (fillCursor ?? edgeCursor) : edgeCursor
    if (isFetching && attempted.current?.legacy) attempted.current = null
    if (
      (!filling && (!shouldLoad || isFetching))
      || count === 0
      || (isError && !retry)
      || (retry && !isError)
      || !loadPage
    ) {
      return
    }
    if (!filling && !retry) {
      if (gate.fenced[direction]) return
      if (atWindowCapacity && gate.pending && gate.pending.direction !== direction) return
      if (atWindowCapacity) {
        const nonScrollable = !root || root.clientHeight <= 0 || root.scrollHeight <= root.clientHeight + 1
        const maxScroll = root ? Math.max(0, root.scrollHeight - root.clientHeight) : 0
        const inOppositeHalf = !nonScrollable && root !== null
          && (direction === "older"
            ? root.scrollTop > maxScroll / 2
            : (maxScroll - root.scrollTop) > maxScroll / 2)
        const requiresUserIntent = nonScrollable || inOppositeHalf || (Boolean(hasMore) && Boolean(oppositeHasMore))
        if (requiresUserIntent && gate.userIntent !== direction) {
          return
        }
      }
    }
    if (attempted.current?.pending) {
      if (activeCursor !== null) {
        if (attempted.current.cursor === activeCursor) return
      } else if (attempted.current.window === requestWindow) {
        return
      }
    }
    if (!retry && attempted.current) {
      if (activeCursor !== null) {
        if (attempted.current.cursor === activeCursor && attempted.current.window === requestWindow) return
      } else if (attempted.current.count === count && attempted.current.window === requestWindow) {
        return
      }
    }
    if (shouldDeferBeforeLoad?.()) return "deferred"
    const attempt = { count, cursor: activeCursor, window: requestWindow, legacy: false, pending: true }
    attempted.current = attempt
    const receive = filling ? onBeforeLoad?.(true) : onBeforeLoad?.()
    if (receive === false) {
      attempted.current = null
      return
    }
    const request = loadPage()
    if (request && !request.accepted) {
      attempted.current = null
      receive?.(request)
      return
    }
    if (retry) gate.fenced[direction] = false
    if (gate.userIntent === direction) gate.userIntent = null
    let pendingEntry: PendingEvictionCheck | null = null
    if (!filling && windowKey !== undefined && (atWindowCapacity || headPageKey !== undefined || tailPageKey !== undefined)) {
      pendingEntry = {
        direction,
        beforeWindow: windowKey,
        beforeHeadKey: headPageKey ?? null,
        beforeTailKey: tailPageKey ?? null,
        beforeEdgeDist: edgeDistance(root, direction),
        beforeAtCapacity: Boolean(atWindowCapacity),
        hasRequest: Boolean(request?.accepted),
        settled: false,
        settledWindow: undefined,
        windowAtSettle: undefined,
      }
      gate.pending = pendingEntry
    }
    attempt.legacy = !request
    attempt.pending = Boolean(request?.accepted)
    receive?.(request)
    if (request?.accepted) {
      const settle = (result?: { status?: string; window?: object }) => {
        attempt.pending = false
        if (!pendingEntry || gate.pending !== pendingEntry) return
        if (result?.status !== "success") {
          gate.pending = null
          return
        }
        pendingEntry.settled = true
        pendingEntry.settledWindow = result.window
        pendingEntry.windowAtSettle = latestCommitRef.current.windowKey
        if (result.window !== undefined && latestCommitRef.current.windowKey === result.window) {
          evaluatePendingEviction(
            gate,
            pendingEntry,
            scrollRef.current,
            latestCommitRef.current.headPageKey,
            latestCommitRef.current.tailPageKey,
          )
        }
      }
      void request.completed.then(settle, () => settle({ status: "error" }))
    }
  }, [
    atWindowCapacity,
    boundLookahead,
    count,
    cursor,
    direction,
    enabled,
    fillCursor,
    fillLoad,
    fillWindow,
    hasMore,
    headPageKey,
    isError,
    isFetching,
    onBeforeLoad,
    onLoad,
    oppositeHasMore,
    requestKey,
    scrollRef,
    tailPageKey,
    windowKey,
  ])

  const loadRef = useRef(load)
  useLayoutEffect(() => {
    loadRef.current = load
  }, [load])

  useEffect(() => {
    load()
  }, [load])

  const hasScrollTrigger = Boolean(
    (enabled && (cursor || hasMore))
    || (fillWindow && fillLoad),
  )

  useEffect(() => {
    const root = scrollRef.current
    if (!root || !hasScrollTrigger) return
    const gate = getWindowGate(root, scrollRef)
    if (!gate.hasObservedScroll) {
      gate.lastScrollTop = root.scrollTop
      gate.lastScrollHeight = root.scrollHeight
      gate.hasObservedScroll = true
    }
    const trigger = () => loadRef.current(false)
    let scrollRafId: number | null = null
    let settleRetries = 0
    const runScrollTrigger = () => {
      scrollRafId = null
      const outcome = loadRef.current(false, () => settleRetries < 2 && hasUnsettledVirtualJump(root))
      if (outcome === "deferred") {
        settleRetries += 1
        scrollRafId = window.requestAnimationFrame(runScrollTrigger)
        return
      }
      settleRetries = 0
    }
    const scheduleScrollTrigger = () => {
      if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
        trigger()
        return
      }
      settleRetries = 0
      if (scrollRafId !== null) return
      scrollRafId = window.requestAnimationFrame(runScrollTrigger)
    }
    const onScroll = () => {
      const sh = root.scrollHeight
      const st = root.scrollTop
      if (gate.hasObservedScroll && Math.abs(sh - gate.lastScrollHeight) <= 1) {
        if (st < gate.lastScrollTop - 1) {
          gate.fenced.older = false
          gate.userIntent = "older"
        } else if (st > gate.lastScrollTop + 1) {
          gate.fenced.newer = false
          gate.userIntent = "newer"
        }
      }
      gate.lastScrollTop = st
      gate.lastScrollHeight = sh
      gate.hasObservedScroll = true
      scheduleScrollTrigger()
    }
    gate.triggers[direction] = scheduleScrollTrigger
    gate.listenersRefCount += 1
    if (gate.listenersRefCount === 1) {
      gate.detachListeners = attachGateUserIntentListeners(root, gate)
    }
    if (typeof root.addEventListener === "function") {
      root.addEventListener("scroll", onScroll, { passive: true })
    }
    const onResize = () => {
      if (root.clientHeight > 0 && root.scrollHeight <= root.clientHeight + 1) {
        trigger()
        return
      }
      scheduleScrollTrigger()
    }
    let ro: ResizeObserver | null = null
    let mo: MutationObserver | null = null
    let rowsEl: HTMLElement | null = null
    let contentEl: HTMLElement | null = null
    if (typeof Element !== "undefined" && root instanceof Element && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(onResize)
      ro.observe(root)
      rowsEl = root.querySelector<HTMLElement>(MESSAGE_ROWS_SELECTOR)
      if (rowsEl) ro.observe(rowsEl)
      contentEl = root.querySelector<HTMLElement>(MESSAGE_LIST_CONTENT_SELECTOR)
      if (typeof MutationObserver !== "undefined") {
        mo = new MutationObserver(() => {
          const nextContent = root.querySelector<HTMLElement>(MESSAGE_LIST_CONTENT_SELECTOR)
          if (nextContent && nextContent !== contentEl) {
            contentEl = nextContent
            mo?.observe(nextContent, { childList: true })
          }
          const nextRows = root.querySelector<HTMLElement>(MESSAGE_ROWS_SELECTOR)
          if (nextRows === rowsEl) return
          if (rowsEl) ro?.unobserve(rowsEl)
          rowsEl = nextRows
          if (rowsEl) ro?.observe(rowsEl)
          onResize()
        })
        mo.observe(root, { childList: true })
        if (contentEl) mo.observe(contentEl, { childList: true })
      }
    }
    return () => {
      if (scrollRafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(scrollRafId)
      }
      if (typeof root.removeEventListener === "function") {
        root.removeEventListener("scroll", onScroll)
      }
      if (gate.triggers[direction] === scheduleScrollTrigger) {
        gate.triggers[direction] = null
      }
      gate.listenersRefCount = Math.max(0, gate.listenersRefCount - 1)
      if (gate.listenersRefCount === 0) {
        gate.detachListeners?.()
        gate.detachListeners = null
      }
      ro?.disconnect()
      mo?.disconnect()
    }
  }, [direction, hasScrollTrigger, scrollRef])

  return useCallback(() => load(true), [load])
}
