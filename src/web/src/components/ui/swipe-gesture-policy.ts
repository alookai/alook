export type SwipeDirection = "left" | "right" | "up" | "down"

export function resolveElementTarget(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target
  if (target instanceof Node) return target.parentElement
  return null
}

export function isHorizontallyScrollableElement(element: Element, view: Window): boolean {
  if (!(element instanceof HTMLElement)) return false
  if (element.scrollWidth <= element.clientWidth + 1) return false
  const overflowX = view.getComputedStyle(element).overflowX
  return overflowX === "auto" || overflowX === "scroll" || overflowX === "overlay"
}

export function hasHorizontalScrollableAncestor(
  target: EventTarget | null,
  boundary: HTMLElement | null,
  options?: { includeBoundary?: boolean },
): boolean {
  if (!boundary) return false
  const view = boundary.ownerDocument.defaultView
  if (!view) return false
  const includeBoundary = options?.includeBoundary ?? false
  const start = resolveElementTarget(target)
  if (!start || !boundary.contains(start)) return false
  for (let element: Element | null = start; element; element = element.parentElement) {
    if (element === boundary && !includeBoundary) break
    if (isHorizontallyScrollableElement(element, view)) return true
    if (element === boundary) break
  }
  return false
}

const INTERACTIVE_START = "button,a,[role='button'],[role='link']"
const OVERLAY_DISMISS_CHROME_START = "button,a,[role='button'],[role='link'],[role='tab']"
const PROTECTED_START = [
  "input", "textarea", "select", "label", "summary", "audio", "video", "canvas", "iframe",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='slider']", "[data-slot='slider']", "[data-slot='slider-control']", "[role='textbox']",
  "[role='spinbutton']", "[role='combobox']", "[role='option']", "[role='menuitem']",
  "[draggable='true']", "[data-swipe-ignore]",
  "[data-slot='resizable-handle']", "[data-dnd-handle]",
].join(",")

export function canStartSwipe({
  target, x, y, root, enabled, pointerType, touches = 1, kind = "overlay", swipeDirection = "right",
}: {
  target: EventTarget | null
  x: number
  y?: number
  root: HTMLElement
  enabled: boolean
  pointerType: string
  touches?: number
  kind?: "page" | "overlay"
  swipeDirection?: SwipeDirection
}) {
  if (!enabled || pointerType !== "touch" || touches !== 1 || !(target instanceof Element)) return false
  if (target.closest(PROTECTED_START)) return false
  const dismissSurface = kind === "overlay"
    ? target.closest("[data-swipe-dismiss-surface]")
    : null
  const inDismissSurface = Boolean(dismissSurface && root.contains(dismissSurface))
  for (let control: Element | null = target; control; control = control.parentElement) {
    if (control.matches("[role='tab']")) {
      if (!inDismissSurface) return false
      continue
    }
    if (control.matches(INTERACTIVE_START)) {
      if (inDismissSurface && root.contains(control) && control.matches(OVERLAY_DISMISS_CHROME_START)) continue
      if (kind === "page" && root.contains(control) && control.hasAttribute("data-page-swipe-navigation-row")) continue
      return false
    }
  }
  const document = root.ownerDocument
  const view = document.defaultView
  const selection = document.getSelection()
  if (!view || selection && !selection.isCollapsed && selection.rangeCount > 0) return false
  if (view.visualViewport && view.visualViewport.scale !== 1) return false
  if (kind === "page" && !isAndroidView(view) && (x < 0 || x > 96)) return false
  const width = document.documentElement.clientWidth || view.innerWidth
  const edges = systemGestureEdges(view, width)
  if (!edges || x < edges.left || x > width - edges.right) return false
  if (kind === "page" && x > edges.left + Math.min(96, width / 4)) return false
  const height = document.documentElement.clientHeight || view.innerHeight
  if (y !== undefined && (y < 24 || y > height - 32)) return false
  const crossAxis = swipeDirection === "down" || swipeDirection === "up" ? "x" : "y"
  for (let element: Element | null = target; element && root.contains(element); element = element.parentElement) {
    const ignore = element.getAttribute("data-base-ui-swipe-ignore")
    if (ignore !== null) {
      const allowedCrossAxis = ignore === crossAxis && (
        kind === "overlay"
        || (kind === "page" && element.hasAttribute("data-page-swipe-reply-row"))
      )
      if (!allowedCrossAxis) return false
    }
    if (isHorizontallyScrollableElement(element, view)) return false
    if (element === root) break
  }
  return true
}

export function isSystemSwipeStart(root: HTMLElement, x: number) {
  const view = root.ownerDocument.defaultView
  if (!view) return false
  const width = root.ownerDocument.documentElement.clientWidth || view.innerWidth
  const edges = systemGestureEdges(view, width)
  return edges !== null && (x < edges.left || x > width - edges.right)
}

function isAndroidView(view: Window): boolean {
  const runtime = (view as Window & { __ALOOK_NATIVE_RUNTIME__?: { platform?: string } }).__ALOOK_NATIVE_RUNTIME__
  return runtime?.platform ? runtime.platform === "android" : /android/i.test(view.navigator.userAgent)
}

function systemGestureEdges(view: Window, width: number): { left: number; right: number } | null {
  if (!isAndroidView(view)) return { left: 0, right: 0 }
  const native = (view as Window & { __alookNativeBridge?: { getSystemGestureRegion?: () => unknown } }).__alookNativeBridge
  if (!native?.getSystemGestureRegion) return "__TAURI__" in view ? null : { left: 0, right: 0 }
  try {
    const raw = native.getSystemGestureRegion()
    const region: unknown = typeof raw === "string" ? JSON.parse(raw) : raw
    if (!region || typeof region !== "object" || !("left" in region) || !("right" in region) || !("width" in region)) return null
    const { left, right, width: nativeWidth } = region
    if (typeof left !== "number" || typeof right !== "number" || typeof nativeWidth !== "number"
      || !Number.isFinite(left) || !Number.isFinite(right) || !Number.isFinite(nativeWidth)
      || left < 0 || right < 0 || nativeWidth <= 0 || left + right > nativeWidth) return null
    return { left: left * width / nativeWidth, right: right * width / nativeWidth }
  } catch {
    return null
  }
}
