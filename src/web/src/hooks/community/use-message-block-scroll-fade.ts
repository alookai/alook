import { useEffect, type RefObject } from "react"

const MESSAGE_BLOCK_SCROLL_FADE_EPSILON_PX = 1

export type VerticalScrollFade = "none" | "top" | "bottom" | "both"
export type HorizontalScrollFade = "none" | "left" | "right" | "both"

type ScrollFadeAxes = {
  y: VerticalScrollFade
  x: HorizontalScrollFade
}

export function computeVerticalScrollFade({
  scrollTop,
  scrollHeight,
  clientHeight,
}: {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}): VerticalScrollFade {
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight)
  if (maxScrollTop <= MESSAGE_BLOCK_SCROLL_FADE_EPSILON_PX) return "none"
  const clampedTop = Math.max(0, Math.min(maxScrollTop, scrollTop))
  const canScrollUp = clampedTop > MESSAGE_BLOCK_SCROLL_FADE_EPSILON_PX
  const canScrollDown = clampedTop < maxScrollTop - MESSAGE_BLOCK_SCROLL_FADE_EPSILON_PX
  if (canScrollUp && canScrollDown) return "both"
  if (canScrollUp) return "top"
  if (canScrollDown) return "bottom"
  return "none"
}

export function computeHorizontalScrollFade({
  scrollLeft,
  scrollWidth,
  clientWidth,
  rtl = false,
}: {
  scrollLeft: number
  scrollWidth: number
  clientWidth: number
  rtl?: boolean
}): HorizontalScrollFade {
  const maxScrollLeft = Math.max(0, scrollWidth - clientWidth)
  if (maxScrollLeft <= MESSAGE_BLOCK_SCROLL_FADE_EPSILON_PX) return "none"
  if (rtl) {
    const distanceFromRight = Math.max(0, Math.min(maxScrollLeft, Math.abs(scrollLeft)))
    const canScrollRight = distanceFromRight > MESSAGE_BLOCK_SCROLL_FADE_EPSILON_PX
    const canScrollLeft = distanceFromRight < maxScrollLeft - MESSAGE_BLOCK_SCROLL_FADE_EPSILON_PX
    if (canScrollLeft && canScrollRight) return "both"
    if (canScrollLeft) return "left"
    if (canScrollRight) return "right"
    return "none"
  }
  const clampedLeft = Math.max(0, Math.min(maxScrollLeft, scrollLeft))
  const canScrollLeft = clampedLeft > MESSAGE_BLOCK_SCROLL_FADE_EPSILON_PX
  const canScrollRight = clampedLeft < maxScrollLeft - MESSAGE_BLOCK_SCROLL_FADE_EPSILON_PX
  if (canScrollLeft && canScrollRight) return "both"
  if (canScrollLeft) return "left"
  if (canScrollRight) return "right"
  return "none"
}

export function collectMessageScrollableBlocks(root: HTMLElement): HTMLElement[] {
  const targets = new Set<HTMLElement>()
  for (const codeBody of root.querySelectorAll<HTMLElement>('[data-streamdown="code-block-body"]')) {
    targets.add(codeBody)
  }
  for (const wrapper of root.querySelectorAll<HTMLElement>('[data-streamdown="table-wrapper"]')) {
    const viewport = wrapper.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    if (viewport && viewport.querySelector('[data-streamdown="table"]')) {
      targets.add(viewport)
      continue
    }
    for (const child of Array.from(wrapper.children)) {
      if (child instanceof HTMLElement && child.querySelector('[data-streamdown="table"]')) {
        targets.add(child)
        break
      }
    }
  }
  return [...targets]
}

function readElementScrollFade(element: HTMLElement): ScrollFadeAxes {
  const scrollWidth = element.scrollWidth
  const clientWidth = element.clientWidth
  const y = computeVerticalScrollFade({
    scrollTop: element.scrollTop,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
  })
  const hasHorizontalOverflow = scrollWidth - clientWidth > MESSAGE_BLOCK_SCROLL_FADE_EPSILON_PX
  const rtl = hasHorizontalOverflow && typeof getComputedStyle === "function" && getComputedStyle(element).direction === "rtl"
  const x = hasHorizontalOverflow
    ? computeHorizontalScrollFade({
        scrollLeft: element.scrollLeft,
        scrollWidth,
        clientWidth,
        rtl,
      })
    : "none"
  return { y, x }
}

function writeElementScrollFade(element: HTMLElement, axes: ScrollFadeAxes): void {
  if (element.getAttribute("data-scroll-fade-y") !== axes.y) {
    element.setAttribute("data-scroll-fade-y", axes.y)
  }
  if (element.getAttribute("data-scroll-fade-x") !== axes.x) {
    element.setAttribute("data-scroll-fade-x", axes.x)
  }
}

function syncElementScrollFade(element: HTMLElement): ScrollFadeAxes {
  const axes = readElementScrollFade(element)
  writeElementScrollFade(element, axes)
  return axes
}

function syncScrollFadeBatch(elements: Iterable<HTMLElement>): void {
  const batch: Array<{ element: HTMLElement; axes: ScrollFadeAxes }> = []
  for (const target of elements) {
    if (!target.isConnected) continue
    batch.push({ element: target, axes: readElementScrollFade(target) })
  }
  for (let i = 0; i < batch.length; i += 1) {
    const entry = batch[i]!
    writeElementScrollFade(entry.element, entry.axes)
  }
}

// Single shared ResizeObserver across all mounted message blocks so Chromium
// delivers every resized code/table block in one callback (1 pure read pass
// followed by 1 pure write pass, eliminating interleaved Read-Write forced
// layouts across rows during virtualized scrolling).
let sharedObserverCtor: typeof ResizeObserver | null = null
let sharedResizeObserver: ResizeObserver | null = null
const sharedOwnerByObserved = new Map<Element, HTMLElement>()
const sharedObservedTargets = new Set<HTMLElement>()

function getSharedScrollFadeResizeObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null
  if (!sharedResizeObserver || sharedObserverCtor !== ResizeObserver) {
    sharedResizeObserver?.disconnect()
    sharedOwnerByObserved.clear()
    sharedObservedTargets.clear()
    sharedObserverCtor = ResizeObserver
    sharedResizeObserver = new ResizeObserver((entries) => {
      const toSync = new Set<HTMLElement>()
      for (const entry of entries) {
        const owner = sharedOwnerByObserved.get(entry.target)
        if (owner) toSync.add(owner)
      }
      if (entries.length > 0 && toSync.size === 0) return
      syncScrollFadeBatch(toSync.size === 0 ? sharedObservedTargets : toSync)
    })
  }
  return sharedResizeObserver
}

// Batch initial mount scroll-fade syncs when ResizeObserver is unavailable.
const pendingInitialFadeSync = new Set<HTMLElement>()
let initialFadeFlushScheduled = false

function scheduleInitialScrollFadeSync(element: HTMLElement): void {
  pendingInitialFadeSync.add(element)
  if (initialFadeFlushScheduled) return
  initialFadeFlushScheduled = true
  queueMicrotask(() => {
    initialFadeFlushScheduled = false
    const targets = Array.from(pendingInitialFadeSync)
    pendingInitialFadeSync.clear()
    syncScrollFadeBatch(targets)
  })
}

export function useMessageBlockScrollFade(
  rootRef: RefObject<HTMLElement | null>,
  contentKey: string,
): void {
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const targets = collectMessageScrollableBlocks(root)
    if (targets.length === 0) return

    const resizeObserver = getSharedScrollFadeResizeObserver()
    const observedChildren = new Map<HTMLElement, Element | null>()
    const scrollListeners = new Map<HTMLElement, () => void>()

    const bindChild = (target: HTMLElement) => {
      if (!resizeObserver) return
      const previous = observedChildren.get(target) ?? null
      const next = target.firstElementChild
      if (previous === next) return
      if (previous) {
        resizeObserver.unobserve(previous)
        sharedOwnerByObserved.delete(previous)
      }
      observedChildren.set(target, next)
      if (next) {
        sharedOwnerByObserved.set(next, target)
        resizeObserver.observe(next)
      }
    }

    const mutationObserver = typeof MutationObserver !== "undefined"
      ? new MutationObserver((records) => {
          const toSync = new Set<HTMLElement>()
          for (const record of records) {
            if (record.target instanceof HTMLElement && scrollListeners.has(record.target)) {
              toSync.add(record.target)
            }
          }
          for (const target of toSync) {
            bindChild(target)
            if (!resizeObserver) syncElementScrollFade(target)
          }
        })
      : null

    for (const target of targets) {
      const handleScroll = () => {
        syncElementScrollFade(target)
      }
      scrollListeners.set(target, handleScroll)
      target.addEventListener("scroll", handleScroll, { passive: true })
      if (resizeObserver) {
        sharedObservedTargets.add(target)
        sharedOwnerByObserved.set(target, target)
        resizeObserver.observe(target)
        bindChild(target)
      } else {
        scheduleInitialScrollFadeSync(target)
      }
      mutationObserver?.observe(target, { childList: true })
    }

    return () => {
      for (const [target, handleScroll] of scrollListeners) {
        pendingInitialFadeSync.delete(target)
        target.removeEventListener("scroll", handleScroll)
        if (resizeObserver) {
          resizeObserver.unobserve(target)
          sharedOwnerByObserved.delete(target)
          sharedObservedTargets.delete(target)
          const child = observedChildren.get(target)
          if (child) {
            resizeObserver.unobserve(child)
            sharedOwnerByObserved.delete(child)
          }
        }
      }
      if (sharedResizeObserver && sharedObservedTargets.size === 0) {
        sharedResizeObserver.disconnect()
        sharedResizeObserver = null
      }
      mutationObserver?.disconnect()
    }
  }, [rootRef, contentKey])
}
