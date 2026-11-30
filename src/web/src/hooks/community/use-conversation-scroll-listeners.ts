import { useLayoutEffect, type RefObject } from "react"
import { CONVERSATION_TAIL_SPACE_PX } from "@/lib/community/conversation-layout"
import {
  COMPOSER_ACCESSORY_SLOT,
  COMPOSER_BASE_SELECTOR,
  CONVERSATION_FOOTER_SELECTOR,
  CONVERSATION_SURFACE_SELECTOR,
  FOOTER_SELECTION_ACTIVE_ATTR,
  MESSAGE_LIST_CONTENT_SELECTOR,
  MESSAGE_ROWS_SELECTOR,
  SELECTION_FOOTER_SLOT,
} from "@/lib/community/conversation-dom-contract"
import { useNativeKeyboardSettle } from "@/hooks/use-native-keyboard"
import {
  TOUCH_DRAG_THRESHOLD_PX,
  captureVisibleAnchor,
  computeLoadedBelowCount,
  distanceFromEnd,
  isInteractiveScrollTarget,
  type CapturedAnchor,
  type ConversationScrollRuntime,
  type PositionOutcome,
} from "./use-conversation-scroll-geometry"

export function useConversationScrollListeners({
  scrollRef,
  runtimeRef,
  bumpState,
  compensateAnchor,
  reportReadingMessage,
  settleJumpIfLanded,
  syncTailFlags,
  syncUiSnapshot,
  transitionToReadingHistory,
  updateNewDividerVisibility,
  writeScrollTopInstant,
}: {
  scrollRef: RefObject<HTMLDivElement | null>
  runtimeRef: RefObject<ConversationScrollRuntime>
  bumpState: () => void
  compensateAnchor: (fromResize?: boolean) => void
  reportReadingMessage: (automatic?: boolean, knownAnchor?: CapturedAnchor | null) => void
  settleJumpIfLanded: (allowNotify?: boolean, fromViewportChange?: boolean) => boolean
  syncTailFlags: (root: HTMLDivElement | null) => void
  syncUiSnapshot: (incrementRevision?: boolean, knownBelowCount?: number) => void
  transitionToReadingHistory: (userHandover: boolean, outcome?: PositionOutcome) => void
  updateNewDividerVisibility: (notifyBoundary?: boolean) => void
  writeScrollTopInstant: (root: HTMLDivElement, top: number) => void
}) {
  useLayoutEffect(() => {
    const root = scrollRef.current
    if (!root) return
    const runtime = runtimeRef.current
    const activePointers = runtime.activePointersRef.current

    const captureCurrentAnchor = () => {
      const ctx = runtimeRef.current.propsRef.current
      const anchor = captureVisibleAnchor(root, ctx.items, ctx.viewportInsetEnd)
      if (runtimeRef.current.stateRef.current.mode === "reading-history" && anchor) {
        runtimeRef.current.stateRef.current = { mode: "reading-history", ...anchor }
      }
      return anchor
    }

    const tryRestorePinnedOnDownward = (fromRelease = false) => {
      const ctx = runtimeRef.current.propsRef.current
      if (runtimeRef.current.activeTouchRef.current?.dragged || Array.from(activePointers.values()).some((pointer) => pointer.dragged)) return
      if (runtimeRef.current.stateRef.current.mode !== "reading-history" || !runtimeRef.current.readReadyRef.current || ctx.dataState !== "ready"
        || ctx.hasMoreNewer || ctx.isFetchingNewer || runtimeRef.current.paginationRef.current?.direction === "newer") return
      if (runtimeRef.current.readingNewRef.current) return
      const dist = distanceFromEnd(root)
      const nearPhysicalEnd = dist <= CONVERSATION_TAIL_SPACE_PX
      if (runtimeRef.current.upwardIntentRef.current && !(fromRelease && nearPhysicalEnd)) return
      const below = computeLoadedBelowCount(ctx.items, root, ctx.viewportInsetEnd)
      if (nearPhysicalEnd || below === 0) {
        runtimeRef.current.upwardIntentRef.current = false
        runtimeRef.current.stateRef.current = { mode: "pinned-to-bottom" }
        runtimeRef.current.followSuspendedRef.current = false
        runtimeRef.current.followingTailRef.current = true
        runtimeRef.current.readingTailRef.current = nearPhysicalEnd
        bumpState()
      }
    }

    const onUserIntent = (towardEnd: boolean) => {
      runtimeRef.current.programmaticScrollRef.current = null
      runtimeRef.current.upwardIntentRef.current = !towardEnd
      const wasReadingHistory = runtimeRef.current.stateRef.current.mode === "reading-history"
      if (!wasReadingHistory) {
        transitionToReadingHistory(true)
      } else {
        runtimeRef.current.manualOriginEpochRef.current = runtimeRef.current.epochRef.current
        runtimeRef.current.presentOriginEpochRef.current = null
        runtimeRef.current.followSuspendedRef.current = true
        runtimeRef.current.followingTailRef.current = false
        runtimeRef.current.readingTailRef.current = false
        captureCurrentAnchor()
      }
      if (towardEnd) {
        tryRestorePinnedOnDownward(false)
      }
    }

    const onScroll = () => {
      const ctx = runtimeRef.current.propsRef.current
      const prevGeo = runtimeRef.current.prevGeometryRef.current
      const viewportChangedBeforeScroll = !!prevGeo && (
        prevGeo.clientHeight !== root.clientHeight
        || prevGeo.clientWidth !== root.clientWidth
        || prevGeo.tailPaddingEnd !== ctx.tailPaddingEnd
      )
      if (viewportChangedBeforeScroll && (runtimeRef.current.stateRef.current.mode !== "jumping-to-target" || !runtimeRef.current.presentOpRef.current)) {
        compensateAnchor(true)
        syncTailFlags(root)
        updateNewDividerVisibility(true)
        return
      }
      const prevTop = prevGeo?.scrollTop ?? root.scrollTop
      const delta = root.scrollTop - prevTop
      const prog = runtimeRef.current.programmaticScrollRef.current
      const landedProgrammaticScroll = !!prog && Math.abs(root.scrollTop - prog.target) <= (prog.smooth ? 1 : 0.25)
      const inFlightSmoothScroll = !!prog && prog.smooth && !landedProgrammaticScroll && (
        (prog.target >= prevTop && delta >= -0.5 && root.scrollTop <= prog.target + 1)
        || (prog.target <= prevTop && delta <= 0.5 && root.scrollTop >= prog.target - 1)
      )
      const isOwnProgrammaticScroll = landedProgrammaticScroll || inFlightSmoothScroll
      if (prog) {
        if (landedProgrammaticScroll) {
          runtimeRef.current.programmaticScrollRef.current = null
          if (runtimeRef.current.stateRef.current.mode === "jumping-to-target") settleJumpIfLanded(true)
        } else if (!prog.smooth || !inFlightSmoothScroll) {
          runtimeRef.current.programmaticScrollRef.current = null
        }
      }

      const dist = distanceFromEnd(root)
      const scrollHeightChanged = !!prevGeo && prevGeo.scrollHeight !== root.scrollHeight
      const canRePinBottom = runtimeRef.current.stateRef.current.mode === "pinned-to-bottom"
        && !runtimeRef.current.followSuspendedRef.current
        && !(ctx.hasMoreNewer && ctx.dataState === "ready" && runtimeRef.current.initialSettledRef.current)

      if (runtimeRef.current.stateRef.current.mode === "pinned-to-bottom" && runtimeRef.current.suspendedTailRef.current !== null && !isOwnProgrammaticScroll) {
        if (canRePinBottom && ctx.initialScrollReady && ctx.items.some((item) => item.kind === "message") && !ctx.hasMoreNewer && !ctx.presentPending && root.clientHeight > 0) {
          compensateAnchor(true)
        }
        syncTailFlags(root)
        updateNewDividerVisibility(true)
        return
      }

      if (scrollHeightChanged && canRePinBottom) {
        compensateAnchor(true)
        syncTailFlags(root)
        updateNewDividerVisibility(true)
        return
      }

      let capturedAnchor: CapturedAnchor | null | undefined

      if (!isOwnProgrammaticScroll && Math.abs(delta) > 0.5) {
        if (runtimeRef.current.activeTouchRef.current) runtimeRef.current.activeTouchRef.current.dragged = true
        for (const pointer of activePointers.values()) pointer.dragged = true
      }

      if (runtimeRef.current.stateRef.current.mode === "pinned-to-bottom" && !isOwnProgrammaticScroll) {
        if (dist > CONVERSATION_TAIL_SPACE_PX && delta < -0.5 && !scrollHeightChanged) {
          runtimeRef.current.upwardIntentRef.current = true
          transitionToReadingHistory(true)
        } else if (dist > CONVERSATION_TAIL_SPACE_PX && canRePinBottom && runtimeRef.current.readingTailRef.current) {
          compensateAnchor(true)
          syncTailFlags(root)
          updateNewDividerVisibility(true)
          return
        }
      } else if (runtimeRef.current.stateRef.current.mode === "reading-history") {
        if (delta > 0.5) {
          runtimeRef.current.upwardIntentRef.current = false
          tryRestorePinnedOnDownward(false)
        } else if (delta < -0.5) {
          runtimeRef.current.upwardIntentRef.current = true
        }
        capturedAnchor = captureCurrentAnchor()
      } else if (runtimeRef.current.stateRef.current.mode === "jumping-to-target") {
        const scrollHeightUnchanged = !prevGeo || prevGeo.scrollHeight === root.scrollHeight
        if (!isOwnProgrammaticScroll && Math.abs(delta) > 0.5 && !viewportChangedBeforeScroll && scrollHeightUnchanged && (!!prog || runtimeRef.current.initialSettledRef.current)) {
          runtimeRef.current.upwardIntentRef.current = delta < -0.5
          transitionToReadingHistory(true)
          if (delta > 0.5) tryRestorePinnedOnDownward(false)
          capturedAnchor = captureCurrentAnchor()
        } else {
          settleJumpIfLanded(true)
        }
      }

      runtimeRef.current.prevGeometryRef.current = {
        clientHeight: root.clientHeight,
        clientWidth: root.clientWidth,
        scrollHeight: root.scrollHeight,
        scrollTop: root.scrollTop,
        tailPaddingEnd: ctx.tailPaddingEnd,
      }
      syncTailFlags(root)
      updateNewDividerVisibility(true)
      if (!isOwnProgrammaticScroll) reportReadingMessage(false, capturedAnchor)
    }

    const onWheel = (event: WheelEvent) => {
      if (event.deltaY !== 0) onUserIntent(event.deltaY > 0)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
        onUserIntent(["ArrowDown", "PageDown", "End"].includes(event.key) || (event.key === " " && !event.shiftKey))
      }
    }
    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0]
      runtimeRef.current.activeTouchRef.current = {
        startY: touch?.clientY ?? 0,
        interactive: isInteractiveScrollTarget(event.target),
        dragged: false,
      }
    }
    const onTouchMove = (event: TouchEvent) => {
      const active = runtimeRef.current.activeTouchRef.current
      const touch = event.touches[0]
      if (!active || !touch || active.dragged || active.interactive) return
      const deltaY = touch.clientY - active.startY
      if (Math.abs(deltaY) < TOUCH_DRAG_THRESHOLD_PX) return
      active.dragged = true
      onUserIntent(deltaY < 0)
    }
    const onTouchEnd = (event: TouchEvent) => {
      const prev = runtimeRef.current.activeTouchRef.current
      if (event.touches.length > 0) return
      runtimeRef.current.activeTouchRef.current = null
      if (prev?.dragged) tryRestorePinnedOnDownward(true)
    }
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "touch" && event.pointerType !== "pen") return
      activePointers.set(event.pointerId, {
        startY: event.clientY,
        interactive: isInteractiveScrollTarget(event.target),
        dragged: false,
      })
    }
    const onPointerMove = (event: PointerEvent) => {
      const active = activePointers.get(event.pointerId)
      if (!active || active.dragged || active.interactive) return
      const deltaY = event.clientY - active.startY
      if (Math.abs(deltaY) < TOUCH_DRAG_THRESHOLD_PX) return
      active.dragged = true
      onUserIntent(deltaY < 0)
    }
    const onPointerUp = (event: PointerEvent) => {
      const entry = activePointers.get(event.pointerId)
      if (!entry) return
      activePointers.delete(event.pointerId)
      if (entry.dragged && activePointers.size === 0) tryRestorePinnedOnDownward(true)
    }
    const onBlur = () => {
      runtimeRef.current.activeTouchRef.current = null
      activePointers.clear()
    }

    root.addEventListener("scroll", onScroll, { passive: true })
    root.addEventListener("wheel", onWheel, { passive: true })
    root.addEventListener("keydown", onKeyDown)
    root.addEventListener("touchstart", onTouchStart, { passive: true })
    root.addEventListener("touchmove", onTouchMove, { passive: true })
    root.addEventListener("touchend", onTouchEnd, { passive: true })
    root.addEventListener("touchcancel", onTouchEnd, { passive: true })
    root.addEventListener("pointerdown", onPointerDown)
    root.ownerDocument.addEventListener("pointermove", onPointerMove, { passive: true })
    root.ownerDocument.addEventListener("pointerup", onPointerUp)
    root.ownerDocument.addEventListener("pointercancel", onPointerUp)
    root.ownerDocument.defaultView?.addEventListener("blur", onBlur)

    const ro = new ResizeObserver(() => {
      attachFooterTargets()
      compensateAnchor(true)
      updateNewDividerVisibility(false)
      if (!runtimeRef.current.entryResolvedRef.current || runtimeRef.current.stateRef.current.mode === "jumping-to-target") {
        bumpState()
      } else {
        syncUiSnapshot(false)
      }
    })
    ro.observe(root)
    let observedRowsEl: HTMLElement | null = root.querySelector<HTMLElement>(MESSAGE_ROWS_SELECTOR)
    if (observedRowsEl) ro.observe(observedRowsEl)
    let observedContentEl: HTMLElement | null = root.querySelector<HTMLElement>(MESSAGE_LIST_CONTENT_SELECTOR)

    const mo = new MutationObserver(() => {
      const nextContent = root.querySelector<HTMLElement>(MESSAGE_LIST_CONTENT_SELECTOR)
      if (nextContent && nextContent !== observedContentEl) {
        observedContentEl = nextContent
        mo.observe(nextContent, { childList: true })
      }
      const nextRows = root.querySelector<HTMLElement>(MESSAGE_ROWS_SELECTOR)
      if (nextRows === observedRowsEl) return
      if (observedRowsEl) ro.unobserve(observedRowsEl)
      observedRowsEl = nextRows
      if (observedRowsEl) ro.observe(observedRowsEl)
    })
    mo.observe(root, { childList: true })
    if (observedContentEl) mo.observe(observedContentEl, { childList: true })

    const footer = root.closest<HTMLElement>(CONVERSATION_SURFACE_SELECTOR)
      ?.querySelector<HTMLElement>(CONVERSATION_FOOTER_SELECTOR)
    let footerCheckScheduled = false
    let footerEffectActive = true
    const syncFooterGeometry = () => {
      if (!footerEffectActive || !root.isConnected) return
      const prevGeo = runtimeRef.current.prevGeometryRef.current
      if (
        !prevGeo
        || prevGeo.clientHeight !== root.clientHeight
        || prevGeo.clientWidth !== root.clientWidth
        || prevGeo.tailPaddingEnd !== runtimeRef.current.propsRef.current.tailPaddingEnd
      ) {
        compensateAnchor(true)
        updateNewDividerVisibility(false)
        if (!runtimeRef.current.entryResolvedRef.current || runtimeRef.current.stateRef.current.mode === "jumping-to-target") {
          bumpState()
        } else {
          syncUiSnapshot(false)
        }
      }
    }
    const scheduleFooterGeometryCheck = () => {
      if (footerCheckScheduled) return
      footerCheckScheduled = true
      queueMicrotask(() => {
        footerCheckScheduled = false
        syncFooterGeometry()
      })
    }
    const observedFooterNodes = new WeakSet<Element>()
    const footerMo = footer && typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
        attachFooterTargets()
        scheduleFooterGeometryCheck()
      })
      : null
    const attachFooterTargets = () => {
      if (!footer || !footerMo) return
      const observeShallow = (node: Element | null | undefined, options: MutationObserverInit) => {
        if (!node || observedFooterNodes.has(node)) return
        observedFooterNodes.add(node)
        footerMo.observe(node, options)
      }
      observeShallow(footer, {
        attributes: true,
        attributeFilter: [FOOTER_SELECTION_ACTIVE_ATTR],
        childList: true,
        subtree: false,
      })
      for (const child of footer.children) {
        const slot = child.getAttribute("data-slot")
        if (slot === COMPOSER_ACCESSORY_SLOT || slot === SELECTION_FOOTER_SLOT) continue
        observeShallow(child, { childList: true, subtree: false })
      }
      const composerBase = footer.querySelector<HTMLElement>(COMPOSER_BASE_SELECTOR)
      observeShallow(composerBase?.parentElement, { childList: true, subtree: false })
      const editable = footer.querySelector<HTMLElement>('[contenteditable="true"]')
      observeShallow(editable, { childList: true, subtree: false })
    }
    const onFooterInput = () => {
      attachFooterTargets()
      scheduleFooterGeometryCheck()
    }
    if (footer) {
      ro.observe(footer)
      attachFooterTargets()
      footer.addEventListener("input", onFooterInput)
      footer.addEventListener("focusin", attachFooterTargets)
    }

    return () => {
      footerEffectActive = false
      root.removeEventListener("scroll", onScroll)
      root.removeEventListener("wheel", onWheel)
      root.removeEventListener("keydown", onKeyDown)
      root.removeEventListener("touchstart", onTouchStart)
      root.removeEventListener("touchmove", onTouchMove)
      root.removeEventListener("touchend", onTouchEnd)
      root.removeEventListener("touchcancel", onTouchEnd)
      root.removeEventListener("pointerdown", onPointerDown)
      root.ownerDocument.removeEventListener("pointermove", onPointerMove)
      root.ownerDocument.removeEventListener("pointerup", onPointerUp)
      root.ownerDocument.removeEventListener("pointercancel", onPointerUp)
      root.ownerDocument.defaultView?.removeEventListener("blur", onBlur)
      footer?.removeEventListener("input", onFooterInput)
      footer?.removeEventListener("focusin", attachFooterTargets)
      ro.disconnect()
      mo.disconnect()
      footerMo?.disconnect()
      runtime.activeTouchRef.current = null
      activePointers.clear()
      if (runtime.rafRef.current !== null) {
        window.cancelAnimationFrame(runtime.rafRef.current)
        runtime.rafRef.current = null
      }
    }
  }, [bumpState, compensateAnchor, reportReadingMessage, runtimeRef, scrollRef, settleJumpIfLanded, syncTailFlags, syncUiSnapshot, transitionToReadingHistory, updateNewDividerVisibility])

  useNativeKeyboardSettle(({ deltaInsetPx }) => {
    const root = scrollRef.current
    const ctx = runtimeRef.current.propsRef.current
    if (!root || !ctx.visible || root.clientHeight <= 0 || Math.abs(deltaInsetPx) <= 0.01) return
    const state = runtimeRef.current.stateRef.current
    if (state.mode === "jumping-to-target") return
    const maxScroll = Math.max(0, root.scrollHeight - root.clientHeight)
    const prevGeo = runtimeRef.current.prevGeometryRef.current
    const browserClampedOnGrowth = !!prevGeo
      && deltaInsetPx < 0
      && root.clientHeight > prevGeo.clientHeight
      && prevGeo.scrollTop > maxScroll
      && Math.abs(root.scrollTop - maxScroll) <= 1
    const baseScrollTop = browserClampedOnGrowth ? prevGeo.scrollTop : root.scrollTop
    if (state.mode === "pinned-to-bottom") {
      const nextTop = !runtimeRef.current.followSuspendedRef.current && distanceFromEnd(root) <= CONVERSATION_TAIL_SPACE_PX + Math.max(0, deltaInsetPx)
        ? maxScroll
        : baseScrollTop + deltaInsetPx
      writeScrollTopInstant(root, nextTop)
      syncTailFlags(root)
      return
    }
    writeScrollTopInstant(root, baseScrollTop + deltaInsetPx)
    const refreshed = captureVisibleAnchor(root, ctx.items, ctx.viewportInsetEnd)
    if (refreshed) runtimeRef.current.stateRef.current = { mode: "reading-history", ...refreshed }
    syncTailFlags(root)
  })
}
