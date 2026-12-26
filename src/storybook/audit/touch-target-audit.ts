export const MIN_TOUCH_TARGET_PX = 44
export const MIN_HORIZONTAL_TEXT_TOUCH_WIDTH_PX = 32
export const TOUCH_GEOMETRY_EPSILON_PX = 0.5
export const MIN_EDITABLE_TOUCH_FONT_PX = 16

export function getMinTouchWidthPx(el: HTMLElement): number {
  const isHorizontalStripTextControl =
    (el.classList.contains("alook-btn-touch") || el.classList.contains("alook-tab-touch"))
    && !el.classList.contains("alook-icon-touch")
  return isHorizontalStripTextControl ? MIN_HORIZONTAL_TEXT_TOUCH_WIDTH_PX : MIN_TOUCH_TARGET_PX
}

export type HitBoxRect = {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export type EffectiveHitBox = {
  visual: HitBoxRect
  unclipped: HitBoxRect
  effective: HitBoxRect
  hasAfterExpansion: boolean
  clippedByOverflow: boolean
}

export type TouchTargetViolationKind =
  | "hit-target-too-small"
  | "hit-target-clipped"
  | "hit-target-occluded"
  | "input-font-below-16px"

export type TouchTargetViolation = {
  stage: string
  kind: TouchTargetViolationKind
  selector: string
  visualSize: string
  effectiveSize: string
  detail: string
}

export type TouchTargetAuditResult = {
  sampled: number
  inputFontSampled: number
  violations: TouchTargetViolation[]
}

const TOUCH_INTERACTIVE_SELECTOR = [
  "button:not(:disabled)",
  "a[href]",
  '[role="button"]:not([aria-disabled="true"])',
  '[role="switch"]:not([aria-disabled="true"])',
  '[role="checkbox"]:not([aria-disabled="true"])',
  '[role="radio"]:not([aria-disabled="true"])',
  '[role="tab"]:not([aria-disabled="true"])',
  '[role="menuitem"]:not([aria-disabled="true"])',
  '[role="menuitemcheckbox"]:not([aria-disabled="true"])',
  '[role="menuitemradio"]:not([aria-disabled="true"])',
  '[role="option"]:not([aria-disabled="true"])',
  '[role="combobox"]:not([aria-disabled="true"])',
  '[data-slot="slider-control"]',
  '[data-slot="slider-thumb"]',
  'input:not(:disabled):not([type="hidden"])',
  "textarea:not(:disabled)",
  "select:not(:disabled)",
].join(", ")

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
])

const OVERLAY_ANCESTOR_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[data-slot="popover-content"]',
  '[data-slot="dialog-content"]',
  '[data-slot="sheet-content"]',
  '[data-slot="drawer-content"]',
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="context-menu-content"]',
  '[data-slot="select-content"]',
].join(", ")

function toRect(left: number, top: number, right: number, bottom: number): HitBoxRect {
  const w = Math.max(0, right - left)
  const h = Math.max(0, bottom - top)
  return { left, top, right, bottom, width: w, height: h }
}

function parsePx(raw: string | null | undefined): number {
  if (!raw || raw === "auto" || raw === "none") return Number.NaN
  if (!raw.endsWith("px")) return Number.NaN
  return Number.parseFloat(raw)
}

function describeElement(el: HTMLElement): string {
  const tag = el.tagName.toLowerCase()
  const testId = el.getAttribute("data-testid")
  if (testId) return `${tag}[data-testid="${testId}"]`
  const slot = el.getAttribute("data-slot")
  if (slot) return `${tag}[data-slot="${slot}"]`
  const role = el.getAttribute("role")
  if (role) return `${tag}[role="${role}"]`
  const label = (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 32)
  return label ? `${tag}("${label}")` : tag
}

function isVisibleControl(el: HTMLElement): boolean {
  if (!el.isConnected) return false
  if (el.getAttribute("aria-hidden") === "true") return false
  if (el.closest('[inert], [aria-hidden="true"], [data-storybook-focus-primer]')) return false
  const style = window.getComputedStyle(el)
  if (style.display === "none" || style.visibility === "hidden" || Number.parseFloat(style.opacity) <= 0.01) {
    return false
  }
  if (style.pointerEvents === "none") return false
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0.5 || rect.height <= 0.5) return false
  if (el.classList.contains("sr-only") || (rect.width <= 1.5 && rect.height <= 1.5 && style.overflow === "hidden")) {
    return false
  }
  return true
}

function computeAfterPseudoRect(el: HTMLElement, visual: HitBoxRect): HitBoxRect | null {
  const after = window.getComputedStyle(el, "::after")
  if (!after || after.content === "none" || after.content === "" || after.display === "none" || after.visibility === "hidden") {
    return null
  }
  if (after.position !== "absolute" || after.pointerEvents === "none") return null

  const elStyle = window.getComputedStyle(el)
  const bl = parsePx(elStyle.borderLeftWidth) || 0
  const br = parsePx(elStyle.borderRightWidth) || 0
  const bt = parsePx(elStyle.borderTopWidth) || 0
  const bb = parsePx(elStyle.borderBottomWidth) || 0

  const padLeft = visual.left + bl
  const padRight = visual.right - br
  const padTop = visual.top + bt
  const padBottom = visual.bottom - bb

  const leftPx = parsePx(after.left)
  const rightPx = parsePx(after.right)
  const topPx = parsePx(after.top)
  const bottomPx = parsePx(after.bottom)
  const widthPx = parsePx(after.width)
  const heightPx = parsePx(after.height)

  let left = padLeft
  let right = padRight
  if (Number.isFinite(leftPx) && Number.isFinite(rightPx)) {
    left = padLeft + leftPx
    right = padRight - rightPx
  } else if (Number.isFinite(leftPx) && Number.isFinite(widthPx)) {
    left = padLeft + leftPx
    right = left + widthPx
  } else if (Number.isFinite(rightPx) && Number.isFinite(widthPx)) {
    right = padRight - rightPx
    left = right - widthPx
  }

  let top = padTop
  let bottom = padBottom
  if (Number.isFinite(topPx) && Number.isFinite(bottomPx)) {
    top = padTop + topPx
    bottom = padBottom - bottomPx
  } else if (Number.isFinite(topPx) && Number.isFinite(heightPx)) {
    top = padTop + topPx
    bottom = top + heightPx
  } else if (Number.isFinite(bottomPx) && Number.isFinite(heightPx)) {
    bottom = padBottom - bottomPx
    top = bottom - heightPx
  }

  const rect = toRect(left, top, right, bottom)
  if (rect.width <= 0.5 || rect.height <= 0.5) return null
  return rect
}

export function computeEffectiveHitBox(el: HTMLElement): EffectiveHitBox {
  const raw = el.getBoundingClientRect()
  const visual = toRect(raw.left, raw.top, raw.right, raw.bottom)
  const afterRect = computeAfterPseudoRect(el, visual)
  const unclipped = afterRect
    ? toRect(
        Math.min(visual.left, afterRect.left),
        Math.min(visual.top, afterRect.top),
        Math.max(visual.right, afterRect.right),
        Math.max(visual.bottom, afterRect.bottom),
      )
    : visual

  let effLeft = unclipped.left
  let effTop = unclipped.top
  let effRight = unclipped.right
  let effBottom = unclipped.bottom

  let ancestor = el.parentElement
  while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
    const style = window.getComputedStyle(ancestor)
    const clipsX = style.overflowX === "hidden" || style.overflowX === "clip" || style.overflowX === "auto" || style.overflowX === "scroll"
    const clipsY = style.overflowY === "hidden" || style.overflowY === "clip" || style.overflowY === "auto" || style.overflowY === "scroll"
    if (clipsX || clipsY) {
      const aRect = ancestor.getBoundingClientRect()
      if (clipsX) {
        effLeft = Math.max(effLeft, aRect.left)
        effRight = Math.min(effRight, aRect.right)
      }
      if (clipsY) {
        effTop = Math.max(effTop, aRect.top)
        effBottom = Math.min(effBottom, aRect.bottom)
      }
    }
    ancestor = ancestor.parentElement
  }

  const effective = toRect(effLeft, effTop, effRight, effBottom)
  const hasAfterExpansion = Boolean(
    afterRect
    && (unclipped.width > visual.width + 0.5 || unclipped.height > visual.height + 0.5),
  )
  const clippedByOverflow =
    unclipped.width - effective.width > TOUCH_GEOMETRY_EPSILON_PX
    || unclipped.height - effective.height > TOUCH_GEOMETRY_EPSILON_PX

  return { visual, unclipped, effective, hasAfterExpansion, clippedByOverflow }
}

function isSameControlOrLabel(el: HTMLElement, hit: HTMLElement): boolean {
  if (hit === el || el.contains(hit) || hit.contains(el)) return true
  const label = el.closest("label")
  if (label && (hit === label || label.contains(hit))) return true
  const sliderRoot = el.closest('[data-slot="slider"]')
  if (sliderRoot && sliderRoot.contains(hit)) return true
  return false
}

function shouldSkipControl(el: HTMLElement): boolean {
  if (el.getAttribute("data-slot") === "scroll-area-viewport") return true
  if (el.getAttribute("data-slot") === "resizable-handle" || el.getAttribute("data-slot") === "sheet-resize-handle") return true
  if (el.tagName === "INPUT" && el.closest('[data-slot="slider-thumb"]')) return true
  if (el.hasAttribute("data-alook-touch-audit-ignore")) return true
  return false
}

export type TouchAuditRoot = {
  querySelector<E extends Element = Element>(selectors: string): E | null
  querySelectorAll<E extends Element = Element>(selectors: string): NodeListOf<E>
}

function isScrolledOffscreenInAncestor(el: HTMLElement, visual: HitBoxRect): boolean {
  let ancestor = el.parentElement
  while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
    const style = window.getComputedStyle(ancestor)
    const scrollsX = style.overflowX === "auto" || style.overflowX === "scroll"
    const scrollsY = style.overflowY === "auto" || style.overflowY === "scroll"
    if (scrollsX || scrollsY) {
      const aRect = ancestor.getBoundingClientRect()
      if (scrollsX && (visual.right <= aRect.left + 0.5 || visual.left >= aRect.right - 0.5)) return true
      if (scrollsY && (visual.bottom <= aRect.top + 0.5 || visual.top >= aRect.bottom - 0.5)) return true
    }
    ancestor = ancestor.parentElement
  }
  return false
}

export function checkMobileTouchTargets(
  root: TouchAuditRoot,
  stage: string,
  options?: { checkOcclusion?: boolean },
): TouchTargetAuditResult {
  const minThreshold = MIN_TOUCH_TARGET_PX - TOUCH_GEOMETRY_EPSILON_PX
  const vw = window.innerWidth
  const vh = window.innerHeight
  const checkOcclusion = options?.checkOcclusion ?? true

  const activeOverlay = document.querySelector<HTMLElement>(
    '[role="dialog"][data-open], [role="alertdialog"][data-open], [data-slot="dialog-content"], [data-slot="sheet-content"], [data-slot="dropdown-menu-content"], [data-slot="context-menu-content"], [data-slot="select-content"]',
  )
  const scope: TouchAuditRoot = activeOverlay && isVisibleControl(activeOverlay) ? activeOverlay : root

  const elements = Array.from(scope.querySelectorAll<HTMLElement>(TOUCH_INTERACTIVE_SELECTOR))
  const violations: TouchTargetViolation[] = []
  let sampled = 0

  for (const el of elements) {
    if (shouldSkipControl(el) || !isVisibleControl(el)) continue
    if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") continue

    const box = computeEffectiveHitBox(el)
    if (box.effective.right <= 0 || box.effective.left >= vw || box.effective.bottom <= 0 || box.effective.top >= vh) {
      continue
    }
    if (isScrolledOffscreenInAncestor(el, box.visual)) continue

    sampled += 1
    const visualSize = `${Math.round(box.visual.width * 10) / 10}x${Math.round(box.visual.height * 10) / 10}`
    const effectiveSize = `${Math.round(box.effective.width * 10) / 10}x${Math.round(box.effective.height * 10) / 10}`
    const selector = describeElement(el)

    const minWidthThreshold = getMinTouchWidthPx(el) - TOUCH_GEOMETRY_EPSILON_PX

    const passesWidth = box.effective.width >= minWidthThreshold
    const passesHeight = box.effective.height >= minThreshold
    if (!passesWidth || !passesHeight) {
      const unclippedPasses = box.unclipped.width >= minWidthThreshold && box.unclipped.height >= minThreshold
      violations.push({
        stage,
        kind: unclippedPasses && box.clippedByOverflow ? "hit-target-clipped" : "hit-target-too-small",
        selector,
        visualSize,
        effectiveSize,
        detail: unclippedPasses && box.clippedByOverflow
          ? `unclipped=${Math.round(box.unclipped.width)}x${Math.round(box.unclipped.height)} clipped by overflow ancestor to ${effectiveSize} (< 44px)`
          : `effective hit target ${effectiveSize} < 44x44px (visual=${visualSize})`,
      })
      continue
    }

    if (checkOcclusion && typeof document.elementFromPoint === "function") {
      const cx = box.visual.left + box.visual.width / 2
      const cy = box.visual.top + box.visual.height / 2
      if (cx >= 1 && cx < vw - 1 && cy >= 1 && cy < vh - 1) {
        const hit = document.elementFromPoint(cx, cy) as HTMLElement | null
        if (hit && !isSameControlOrLabel(el, hit)) {
          const hitInOverlay = Boolean(hit.closest(OVERLAY_ANCESTOR_SELECTOR)) && !el.closest(OVERLAY_ANCESTOR_SELECTOR)
          if (!hitInOverlay) {
            violations.push({
              stage,
              kind: "hit-target-occluded",
              selector,
              visualSize,
              effectiveSize,
              detail: `center (${Math.round(cx)},${Math.round(cy)}) occluded by ${describeElement(hit)}`,
            })
          }
        }
      }
    }
  }

  return { sampled, inputFontSampled: 0, violations }
}

export function checkEditableInputFontFloor(
  root: TouchAuditRoot,
  stage: string,
  options?: { forceCheck?: boolean },
): { sampled: number; violations: TouchTargetViolation[] } {
  const isCoarse = options?.forceCheck || (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches)
  if (!isCoarse) return { sampled: 0, violations: [] }

  const activeOverlay = document.querySelector<HTMLElement>(
    '[role="dialog"][data-open], [role="alertdialog"][data-open], [data-slot="dialog-content"], [data-slot="sheet-content"]',
  )
  const scope: TouchAuditRoot = activeOverlay && isVisibleControl(activeOverlay) ? activeOverlay : root
  const candidates = Array.from(scope.querySelectorAll<HTMLElement>('input:not(:disabled), textarea:not(:disabled), [contenteditable="true"]'))
  const violations: TouchTargetViolation[] = []
  let sampled = 0

  for (const el of candidates) {
    if (!isVisibleControl(el)) continue
    if (el instanceof HTMLInputElement) {
      if (el.readOnly || NON_TEXT_INPUT_TYPES.has((el.type || "text").toLowerCase())) continue
    } else if (el instanceof HTMLTextAreaElement) {
      if (el.readOnly) continue
    }
    sampled += 1
    const fontSize = Number.parseFloat(window.getComputedStyle(el).fontSize)
    if (Number.isFinite(fontSize) && fontSize < MIN_EDITABLE_TOUCH_FONT_PX - 0.1) {
      const rect = el.getBoundingClientRect()
      const size = `${Math.round(rect.width)}x${Math.round(rect.height)}`
      violations.push({
        stage,
        kind: "input-font-below-16px",
        selector: describeElement(el),
        visualSize: size,
        effectiveSize: size,
        detail: `computed font-size=${Math.round(fontSize * 10) / 10}px < 16px under pointer: coarse (iOS Safari auto-zoom trap)`,
      })
    }
  }

  return { sampled, violations }
}
