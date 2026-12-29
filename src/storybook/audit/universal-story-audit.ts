import { isElementVisible } from "./rounded-corner-clip-audit"
import {
  checkKeyboardFocusGeometry,
  checkRoundedChildCornerClipping,
  hasVisibleOpenPopupOverlay,
  settleOpenPopupAnimations,
  type KeyboardFocusGeometryViolation,
  type KeyboardFocusGeometryViolationKind,
  type KeyboardFocusPrimer,
  type RoundedChildCornerClippingViolation,
} from "./focus-geometry-audit"
import {
  createPerformanceMetricsCollector,
  createRuntimeHygieneCollector,
  type PerformanceMetricsCollector,
  type PerformanceMetricsResult,
  type RuntimeHygieneCollector,
  type RuntimeHygieneResult,
} from "./story-audit-collectors"
import {
  captureThemeParitySnapshot,
  checkHtmlPreviewOverlayContinuity,
  compareThemeParitySnapshots,
  installThemeParityTransitionFreeze,
  settleHtmlPreviewsForParity,
  type ThemeParityViolation,
  type ThemeParityViolationKind,
} from "./theme-parity-audit"
import {
  checkEditableInputFontFloor,
  checkMobileTouchTargets,
  computeEffectiveHitBox,
  type EffectiveHitBox,
  type TouchTargetViolation,
  type TouchTargetViolationKind,
} from "./touch-target-audit"
import {
  checkThemePackParity,
  type ThemePackParityViolation,
  type ThemePackParityViolationKind,
} from "./theme-pack-parity-audit"
import {
  checkGroupResponsiveParity,
  checkTabsTriggerInlineCountBaseline,
  type LayoutParityViolation,
  type LayoutParityViolationKind,
} from "./layout-parity-audit"

export {
  checkKeyboardFocusGeometry,
  checkRoundedChildCornerClipping,
  settleOpenPopupAnimations,
  type KeyboardFocusGeometryViolation,
  type KeyboardFocusGeometryViolationKind,
  type KeyboardFocusPrimer,
  type RoundedChildCornerClippingViolation,
  createPerformanceMetricsCollector,
  createRuntimeHygieneCollector,
  type PerformanceMetricsCollector,
  type PerformanceMetricsResult,
  type RuntimeHygieneCollector,
  type RuntimeHygieneResult,
  captureThemeParitySnapshot,
  compareThemeParitySnapshots,
  installThemeParityTransitionFreeze,
  type ThemeParityViolation,
  type ThemeParityViolationKind,
  checkEditableInputFontFloor,
  checkMobileTouchTargets,
  computeEffectiveHitBox,
  type EffectiveHitBox,
  type TouchTargetViolation,
  type TouchTargetViolationKind,
  checkThemePackParity,
  type ThemePackParityViolation,
  type ThemePackParityViolationKind,
  checkGroupResponsiveParity,
  checkTabsTriggerInlineCountBaseline,
  type LayoutParityViolation,
  type LayoutParityViolationKind,
}

export type VirtualRowOverlapViolation = {
  stage: string
  containerSelector: string
  prevIndex: number
  nextIndex: number
  prevBottom: number
  nextTop: number
  overlapPx: number
}

export type ActionBarBoundsViolation = {
  stage: string
  barTop: number
  barBottom: number
  wrapperTop: number
  wrapperBottom: number
  reason: "above-wrapper" | "below-wrapper" | "clipped-zero-height"
}

export type HorizontalOverflowViolation = {
  stage: string
  scrollWidth: number
  clientWidth: number
  overflowPx: number
}

export type BrokenImageViolation = {
  stage: string
  src: string
  alt: string
  reason?: string
}

export type HitTestOcclusion = {
  stage: string
  targetTag: string
  targetLabel: string
  hitTag: string
  hitSlot: string | null
}

export type LucideIconBorderRadiusViolation = {
  stage: string
  iconClass: string
  testId: string | null
  borderRadius: string
}

export type GeometryAuditResult = {
  stagesChecked: string[]
  virtualRowOverlaps: VirtualRowOverlapViolation[]
  actionBarViolations: ActionBarBoundsViolation[]
  horizontalOverflows: HorizontalOverflowViolation[]
  brokenImages: BrokenImageViolation[]
  hitTestOcclusions: HitTestOcclusion[]
  hitTestSampled: number
  lucideIconBorderRadiusViolations: LucideIconBorderRadiusViolation[]
  roundedChildCornerClipViolations: RoundedChildCornerClippingViolation[]
  keyboardFocusViolations: KeyboardFocusGeometryViolation[]
  keyboardFocusSampled: number
  keyboardFocusVisibleMatched: number
  touchTargetViolations: TouchTargetViolation[]
  touchTargetSampled: number
  inputFontSampled: number
  themePackParityViolations: ThemePackParityViolation[]
  layoutParityViolations: LayoutParityViolation[]
}

export type ThemeParityResult = {
  checked: boolean
  lightTokensResolved: boolean
  darkTokensResolved: boolean
  missingLightTokens: string[]
  missingDarkTokens: string[]
  darkVirtualRowOverlaps: VirtualRowOverlapViolation[]
  darkActionBarViolations: ActionBarBoundsViolation[]
  darkHorizontalOverflows: HorizontalOverflowViolation[]
  darkLucideIconBorderRadiusViolations: LucideIconBorderRadiusViolation[]
  darkRoundedChildCornerClipViolations: RoundedChildCornerClippingViolation[]
  darkKeyboardFocusViolations: KeyboardFocusGeometryViolation[]
  parityViolations: ThemeParityViolation[]
}

export type UniversalStoryAuditReport = {
  storyId: string
  title: string
  name: string
  theme: "light" | "dark"
  geometry: GeometryAuditResult
  runtime: RuntimeHygieneResult
  performance: PerformanceMetricsResult
  themeParity: ThemeParityResult
}

export type ViewportSetter = (width: number, height: number) => Promise<void>

export type UniversalAuditOptions = {
  root?: HTMLElement
  storyId?: string
  title?: string
  name?: string
  theme?: "light" | "dark"
  setViewport?: ViewportSetter
  primeKeyboardFocus?: KeyboardFocusPrimer
  initialViewport?: { width: number; height: number }
  perturbationWidths?: readonly number[]
  skipViewportPerturbations?: boolean
  skipHorizontalOverflowCheck?: boolean
  skipBrokenImageCheck?: boolean
  skipLucideIconBorderRadiusCheck?: boolean
  skipRoundedChildCornerClipCheck?: boolean
  skipKeyboardFocusGeometryCheck?: boolean
  skipThemeParity?: boolean
  enforceTouchTargetAudit?: boolean
  skipTouchTargetAudit?: boolean
  enforceThemePackParityAudit?: boolean
  skipThemePackParityAudit?: boolean
  htmlPreviewSettleTimeoutMs?: number
  maxHitTestSamples?: number
  maxKeyboardFocusSamples?: number
  mountDurationMs?: number
  runtimeCollector?: RuntimeHygieneCollector
  performanceCollector?: PerformanceMetricsCollector
}

const REQUIRED_THEME_TOKENS = [
  "--background",
  "--foreground",
  "--border",
  "--card",
  "--muted-foreground",
] as const

const HTML_PREVIEW_DEFAULT_SETTLE_TIMEOUT_MS = 4_000

const INTERACTIVE_SELECTOR = [
  "button:not(:disabled)",
  "a[href]",
  '[role="button"]:not([aria-disabled="true"])',
  'input:not(:disabled):not([type="hidden"])',
  "textarea:not(:disabled)",
].join(", ")

const OVERLAY_ANCESTOR_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="tooltip"]',
  '[data-slot="popover-content"]',
  '[data-slot="dialog-content"]',
  '[data-slot="sheet-content"]',
  '[data-slot="drawer-content"]',
  '[data-slot="dropdown-menu-content"]',
].join(", ")

export function waitAnimationFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    let remaining = Math.max(1, count)
    const step = () => {
      remaining -= 1
      if (remaining <= 0) resolve()
      else requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  })
}

const VIEWPORT_SETTLE_MIN_FRAMES = 3
const VIEWPORT_SETTLE_MAX_FRAMES = 15
const VIEWPORT_SETTLE_STABLE_FRAMES = 2

export type AuditQueryRoot = {
  querySelector<E extends Element = Element>(selectors: string): E | null
  querySelectorAll<E extends Element = Element>(selectors: string): NodeListOf<E>
}

function collectVirtualRowContainers(root: AuditQueryRoot): Set<HTMLElement> {
  const containers = new Set<HTMLElement>()
  for (const el of root.querySelectorAll<HTMLElement>("[data-message-rows]")) {
    containers.add(el)
  }
  for (const indexed of root.querySelectorAll<HTMLElement>("[data-index]")) {
    const parent = indexed.parentElement
    if (parent && window.getComputedStyle(indexed).position === "absolute") {
      containers.add(parent)
    }
  }
  return containers
}

function snapshotVirtualRowGeometry(root: AuditQueryRoot): string | null {
  const containers = collectVirtualRowContainers(root)
  if (containers.size === 0) return null
  const parts: string[] = []
  for (const container of containers) {
    if (!isElementVisible(container)) continue
    const rows = Array.from(container.children)
      .filter((child): child is HTMLElement => child instanceof HTMLElement && child.hasAttribute("data-index"))
      .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
      .map((el) => {
        const rect = el.getBoundingClientRect()
        return `${el.dataset.index}:${Math.round(rect.top)}:${Math.round(rect.bottom)}`
      })
    parts.push(rows.join(","))
  }
  return parts.join("|")
}

export async function settleViewportLayout(
  root: AuditQueryRoot,
  targetWidth?: number,
): Promise<void> {
  let prevSignature: string | null = null
  let stableFrames = 0
  for (let frame = 1; frame <= VIEWPORT_SETTLE_MAX_FRAMES; frame += 1) {
    await waitAnimationFrames(1)
    const widthReady = targetWidth === undefined
      || typeof window === "undefined"
      || Math.abs(window.innerWidth - targetWidth) <= 1
      || frame >= VIEWPORT_SETTLE_MIN_FRAMES + VIEWPORT_SETTLE_STABLE_FRAMES
    const signature = snapshotVirtualRowGeometry(root)
    if (signature === null) {
      if (frame >= VIEWPORT_SETTLE_MIN_FRAMES && widthReady) return
      continue
    }
    if (prevSignature !== null && signature === prevSignature) {
      stableFrames += 1
    } else {
      stableFrames = 0
      prevSignature = signature
    }
    if (frame >= VIEWPORT_SETTLE_MIN_FRAMES && widthReady && stableFrames >= VIEWPORT_SETTLE_STABLE_FRAMES) {
      return
    }
  }
}

export function checkVirtualRowOverlaps(
  root: AuditQueryRoot,
  stage: string,
): VirtualRowOverlapViolation[] {
  const violations: VirtualRowOverlapViolation[] = []
  const containers = collectVirtualRowContainers(root)

  for (const container of containers) {
    if (!isElementVisible(container)) continue
    const rows = Array.from(container.children)
      .filter((child): child is HTMLElement => child instanceof HTMLElement && child.hasAttribute("data-index"))
      .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
      .map((el) => ({
        index: Number(el.dataset.index),
        rect: el.getBoundingClientRect(),
      }))
      .filter((row) => Number.isFinite(row.index) && row.rect.height > 0.5)

    for (let i = 1; i < rows.length; i += 1) {
      const prev = rows[i - 1]!
      const next = rows[i]!
      if (next.rect.top < prev.rect.bottom - 1) {
        violations.push({
          stage,
          containerSelector: container.hasAttribute("data-message-rows")
            ? "[data-message-rows]"
            : container.getAttribute("data-slot")
              ? `[data-slot="${container.getAttribute("data-slot")}"]`
              : container.tagName.toLowerCase(),
          prevIndex: prev.index,
          nextIndex: next.index,
          prevBottom: Math.round(prev.rect.bottom * 10) / 10,
          nextTop: Math.round(next.rect.top * 10) / 10,
          overlapPx: Math.round((prev.rect.bottom - next.rect.top) * 10) / 10,
        })
      }
    }
  }
  return violations
}

export function checkActionBarBounds(
  root: AuditQueryRoot,
  stage: string,
): ActionBarBoundsViolation[] {
  const violations: ActionBarBoundsViolation[] = []
  const bars = root.querySelectorAll<HTMLElement>('[data-slot="message-block-action-bar"]')
  for (const bar of bars) {
    const barStyle = window.getComputedStyle(bar)
    if (barStyle.display === "none" || barStyle.visibility === "hidden") continue
    const wrapper = bar.closest<HTMLElement>('.group\\/block, [data-slot="message-block-wrapper"]')
    if (!wrapper || !isElementVisible(wrapper)) continue
    const barRect = bar.getBoundingClientRect()
    const wrapperRect = wrapper.getBoundingClientRect()
    if (barRect.height <= 0.5 || barRect.width <= 0.5) {
      violations.push({
        stage,
        barTop: Math.round(barRect.top * 10) / 10,
        barBottom: Math.round(barRect.bottom * 10) / 10,
        wrapperTop: Math.round(wrapperRect.top * 10) / 10,
        wrapperBottom: Math.round(wrapperRect.bottom * 10) / 10,
        reason: "clipped-zero-height",
      })
      continue
    }
    if (barRect.top < wrapperRect.top - 1) {
      violations.push({
        stage,
        barTop: Math.round(barRect.top * 10) / 10,
        barBottom: Math.round(barRect.bottom * 10) / 10,
        wrapperTop: Math.round(wrapperRect.top * 10) / 10,
        wrapperBottom: Math.round(wrapperRect.bottom * 10) / 10,
        reason: "above-wrapper",
      })
    } else if (barRect.bottom > wrapperRect.bottom + 1) {
      violations.push({
        stage,
        barTop: Math.round(barRect.top * 10) / 10,
        barBottom: Math.round(barRect.bottom * 10) / 10,
        wrapperTop: Math.round(wrapperRect.top * 10) / 10,
        wrapperBottom: Math.round(wrapperRect.bottom * 10) / 10,
        reason: "below-wrapper",
      })
    }
  }
  return violations
}

function isClippedByOverflowAncestor(el: HTMLElement, cx: number, cy: number): boolean {
  let ancestor = el.parentElement
  while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
    const style = window.getComputedStyle(ancestor)
    const clipsX = style.overflowX === "hidden" || style.overflowX === "clip"
    const clipsY = style.overflowY === "hidden" || style.overflowY === "clip"
    if (clipsX || clipsY) {
      const rect = ancestor.getBoundingClientRect()
      if (clipsX && (rect.width <= 0.5 || cx < rect.left || cx > rect.right)) return true
      if (clipsY && (rect.height <= 0.5 || cy < rect.top || cy > rect.bottom)) return true
    }
    ancestor = ancestor.parentElement
  }
  return false
}

export function checkRootHorizontalOverflow(
  stage: string,
  root?: HTMLElement | null,
): HorizontalOverflowViolation | null {
  const docEl = document.documentElement
  const rawScrollWidth = Math.ceil(docEl.scrollWidth)
  const clientWidth = Math.ceil(docEl.clientWidth)
  if (clientWidth <= 0) return null
  if (rawScrollWidth <= clientWidth + 1) return null

  const body = document.body
  const bodyStyle = body ? window.getComputedStyle(body) : null
  const bodyMarginX = bodyStyle
    ? Math.max(0, Number.parseFloat(bodyStyle.marginLeft) || 0) +
      Math.max(0, Number.parseFloat(bodyStyle.marginRight) || 0)
    : 0
  const rootRect = root && root !== docEl && root !== body ? root.getBoundingClientRect() : null
  const effectiveScrollWidth =
    bodyMarginX > 0 &&
    root &&
    rootRect &&
    Math.ceil(rootRect.width) <= clientWidth + 1 &&
    Math.ceil(root.scrollWidth) <= clientWidth + 1
      ? Math.max(clientWidth, rawScrollWidth - Math.ceil(bodyMarginX))
      : rawScrollWidth

  if (effectiveScrollWidth > clientWidth + 1) {
    return {
      stage,
      scrollWidth: effectiveScrollWidth,
      clientWidth,
      overflowPx: effectiveScrollWidth - clientWidth,
    }
  }
  return null
}

function isSameOriginOrLocalImageSrc(src: string): boolean {
  if (src.startsWith("/") || src.startsWith("data:") || src.startsWith("blob:")) return true
  try {
    const parsed = new URL(src, window.location.href)
    if (parsed.protocol === "data:" || parsed.protocol === "blob:") return true
    return parsed.origin === window.location.origin
  } catch {
    return true
  }
}

export async function checkBrokenImages(
  root: AuditQueryRoot,
  stage: string,
): Promise<BrokenImageViolation[]> {
  const imgs = Array.from(root.querySelectorAll<HTMLImageElement>("img")).filter((img) => {
    const src = img.getAttribute("src")
    return Boolean(src) && isSameOriginOrLocalImageSrc(src!)
  })
  const vw = window.innerWidth
  const vh = window.innerHeight
  const isOffscreenLazy = (img: HTMLImageElement) => {
    if (img.loading !== "lazy" || img.complete) return false
    const rect = img.getBoundingClientRect()
    return rect.top >= vh || rect.bottom <= 0 || rect.left >= vw || rect.right <= 0
  }
  const pending = imgs.filter((img) => {
    const src = img.getAttribute("src")
    return Boolean(src) && !img.complete && isElementVisible(img) && !isOffscreenLazy(img)
  })
  if (pending.length > 0) {
    await Promise.all(
      pending.map(
        (img) =>
          new Promise<void>((resolve) => {
            const timer = window.setTimeout(resolve, 1500)
            const done = () => {
              window.clearTimeout(timer)
              resolve()
            }
            img.addEventListener("load", done, { once: true })
            img.addEventListener("error", done, { once: true })
          }),
      ),
    )
  }

  const violations: BrokenImageViolation[] = []
  for (const img of imgs) {
    const src = img.getAttribute("src")
    if (!src) continue
    if (!isElementVisible(img)) continue
    if (isOffscreenLazy(img)) continue
    if (!img.complete || img.naturalWidth === 0) {
      const rect = img.getBoundingClientRect()
      violations.push({
        stage,
        src,
        alt: img.alt || "",
        reason: `complete=${img.complete} natural=${img.naturalWidth}x${img.naturalHeight} loading=${img.loading} rectTop=${Math.round(rect.top)} vh=${vh}`,
      })
    }
  }
  return violations
}

export function checkInteractiveHitTest(
  root: AuditQueryRoot,
  stage: string,
  maxSamples = 24,
): { sampled: number; occlusions: HitTestOcclusion[] } {
  const vw = window.innerWidth
  const vh = window.innerHeight
  if (vw <= 0 || vh <= 0) return { sampled: 0, occlusions: [] }

  const activeModal = document.querySelector<HTMLElement>(
    '[role="dialog"][data-open], [role="alertdialog"][data-open], [data-slot="dialog-content"], [data-slot="sheet-content"], [data-slot="drawer-content"]',
  )
  const searchScope: AuditQueryRoot = activeModal && isElementVisible(activeModal) ? activeModal : root
  const candidates = Array.from(searchScope.querySelectorAll<HTMLElement>(INTERACTIVE_SELECTOR))
  const occlusions: HitTestOcclusion[] = []
  let sampled = 0

  for (const el of candidates) {
    if (sampled >= maxSamples) break
    if (el.getAttribute("aria-hidden") === "true" || el.tabIndex < 0) continue
    if (el.closest('[inert], [aria-hidden="true"]')) continue
    if (!isElementVisible(el)) continue
    const style = window.getComputedStyle(el)
    if (style.pointerEvents === "none") continue

    const rect = el.getBoundingClientRect()
    if (rect.width < 4 || rect.height < 4) continue
    const cx = rect.left + rect.width / 2
    const cy = rect.top + rect.height / 2
    if (cx < 1 || cx >= vw - 1 || cy < 1 || cy >= vh - 1) continue
    if (isClippedByOverflowAncestor(el, cx, cy)) continue

    sampled += 1
    const hit = document.elementFromPoint(cx, cy) as HTMLElement | null
    if (!hit) continue
    if (hit === el || el.contains(hit) || hit.contains(el)) continue
    if (hit.closest(OVERLAY_ANCESTOR_SELECTOR) && !el.closest(OVERLAY_ANCESTOR_SELECTOR)) continue

    occlusions.push({
      stage,
      targetTag: el.tagName.toLowerCase(),
      targetLabel: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 60),
      hitTag: hit.tagName.toLowerCase(),
      hitSlot: hit.getAttribute("data-slot") || hit.getAttribute("data-testid"),
    })
  }
  return { sampled, occlusions }
}

function hasNonZeroRadiusValue(raw: string): boolean {
  if (!raw) return false
  for (const token of raw.trim().split(/\s+/)) {
    const parsed = Number.parseFloat(token)
    if (Number.isFinite(parsed) && parsed > 0.01) return true
  }
  return false
}

export function checkLucideIconBorderRadius(
  root: AuditQueryRoot,
  stage: string,
): LucideIconBorderRadiusViolation[] {
  const violations: LucideIconBorderRadiusViolation[] = []
  for (const svg of root.querySelectorAll<SVGSVGElement>("svg.lucide")) {
    if (!isElementVisible(svg)) continue
    const style = window.getComputedStyle(svg)
    const hasNonZeroCorner =
      hasNonZeroRadiusValue(style.borderTopLeftRadius)
      || hasNonZeroRadiusValue(style.borderTopRightRadius)
      || hasNonZeroRadiusValue(style.borderBottomRightRadius)
      || hasNonZeroRadiusValue(style.borderBottomLeftRadius)
    if (!hasNonZeroCorner) continue
    const iconNameClass = Array.from(svg.classList).find((cls) => cls.startsWith("lucide-"))
    violations.push({
      stage,
      iconClass: iconNameClass ?? "lucide",
      testId: svg.getAttribute("data-testid"),
      borderRadius: style.borderRadius || `${style.borderTopLeftRadius} ${style.borderTopRightRadius} ${style.borderBottomRightRadius} ${style.borderBottomLeftRadius}`,
    })
  }
  return violations
}

function readMissingThemeTokens(surface: HTMLElement): string[] {
  const style = window.getComputedStyle(surface)
  const missing: string[] = []
  for (const token of REQUIRED_THEME_TOKENS) {
    const val = style.getPropertyValue(token).trim()
    if (!val) missing.push(token)
  }
  return missing
}

function findScrollableRoots(root: AuditQueryRoot): HTMLElement[] {
  const found = new Set<HTMLElement>()
  for (const el of root.querySelectorAll<HTMLElement>(
    '[data-testid="community-message-scroller"], [data-slot="scroll-area-viewport"]',
  )) {
    if (isElementVisible(el) && el.scrollHeight > el.clientHeight + 20) {
      found.add(el)
    }
  }
  return Array.from(found).slice(0, 3)
}

function findVisibilityToggleTargets(root: AuditQueryRoot): HTMLElement[] {
  const targets = new Set<HTMLElement>()
  for (const rows of root.querySelectorAll<HTMLElement>("[data-message-rows]")) {
    const scroller = rows.closest<HTMLElement>('[data-testid="community-message-scroller"]') ?? rows.parentElement
    if (scroller && isElementVisible(scroller)) targets.add(scroller)
  }
  return Array.from(targets).slice(0, 2)
}

export async function runUniversalStoryAudit(options: UniversalAuditOptions = {}): Promise<UniversalStoryAuditReport> {
  const root = options.root ?? document.getElementById("storybook-root") ?? document.body
  const stagesChecked: string[] = []
  const virtualRowOverlaps: VirtualRowOverlapViolation[] = []
  const actionBarViolations: ActionBarBoundsViolation[] = []
  const horizontalOverflows: HorizontalOverflowViolation[] = []
  const brokenImages: BrokenImageViolation[] = []
  const hitTestOcclusions: HitTestOcclusion[] = []
  const lucideIconBorderRadiusViolations: LucideIconBorderRadiusViolation[] = []
  const roundedChildCornerClipViolations: RoundedChildCornerClippingViolation[] = []
  const keyboardFocusViolations: KeyboardFocusGeometryViolation[] = []
  const touchTargetViolations: TouchTargetViolation[] = []
  const themePackParityViolations: ThemePackParityViolation[] = []
  const layoutParityViolations: LayoutParityViolation[] = []
  let hitTestSampled = 0
  let keyboardFocusSampled = 0
  let keyboardFocusVisibleMatched = 0
  let touchTargetSampled = 0
  let inputFontSampled = 0

  const runMobileTouchChecks = (stage: string) => {
    if (options.skipTouchTargetAudit) return
    const touch = checkMobileTouchTargets(root, stage)
    touchTargetSampled += touch.sampled
    touchTargetViolations.push(...touch.violations)
    const fontFloor = checkEditableInputFontFloor(root, stage)
    inputFontSampled += fontFloor.sampled
    touchTargetViolations.push(...fontFloor.violations)
  }

  const inspectStage = async (stage: string, includeImagesAndHitTest: boolean) => {
    stagesChecked.push(stage)
    virtualRowOverlaps.push(...checkVirtualRowOverlaps(root, stage))
    actionBarViolations.push(...checkActionBarBounds(root, stage))
    layoutParityViolations.push(
      ...checkGroupResponsiveParity(root, stage),
      ...checkTabsTriggerInlineCountBaseline(root, stage),
    )
    if (!options.skipHorizontalOverflowCheck) {
      const overflow = checkRootHorizontalOverflow(stage, root)
      if (overflow) horizontalOverflows.push(overflow)
    }
    if (includeImagesAndHitTest) {
      if (!options.skipBrokenImageCheck) {
        brokenImages.push(...(await checkBrokenImages(root, stage)))
      }
      if (!options.skipLucideIconBorderRadiusCheck) {
        lucideIconBorderRadiusViolations.push(...checkLucideIconBorderRadius(root, stage))
      }
      const hit = checkInteractiveHitTest(root, stage, options.maxHitTestSamples ?? 24)
      hitTestSampled += hit.sampled
      hitTestOcclusions.push(...hit.occlusions)
      // Run rounded-child corner-clipping BEFORE keyboard focus traversal so open popups are
      // measured in settled resting/highlighted state and cannot be dismissed by focus blur.
      if (!options.skipRoundedChildCornerClipCheck) {
        await settleOpenPopupAnimations(root)
        roundedChildCornerClipViolations.push(...checkRoundedChildCornerClipping(root, stage))
      }
      if (!options.skipKeyboardFocusGeometryCheck) {
        const focusAudit = await checkKeyboardFocusGeometry(root, stage, {
          primeKeyboardFocus: options.primeKeyboardFocus,
          maxSamples: options.maxKeyboardFocusSamples ?? 200,
        })
        keyboardFocusSampled += focusAudit.sampled
        keyboardFocusVisibleMatched += focusAudit.focusVisibleMatched
        keyboardFocusViolations.push(...focusAudit.violations)
      }
    }
  }

  const settleNumberFlows = async () => {
    const numberFlows = Array.from(root.querySelectorAll<HTMLElement>('[data-slot="number-ticker"], number-flow-react'))
    const flowAnimations = numberFlows.flatMap((el) => {
      const anims = el.matches('[data-slot="number-ticker"]')
        ? (typeof el.getAnimations === "function" ? el.getAnimations({ subtree: true }) : [])
        : (el.shadowRoot?.getAnimations() ?? [])
      return anims.filter((anim) => {
        const timing = anim.effect?.getComputedTiming()
        return timing?.iterations !== Infinity
      })
    })
    if (flowAnimations.length > 0) {
      await Promise.allSettled(flowAnimations.map((anim) => anim.finished))
      await waitAnimationFrames(1)
    }
  }

  const surface = root.querySelector<HTMLElement>("[data-storybook-product-surface]") ?? document.documentElement
  const themeParity: ThemeParityResult = {
    checked: false,
    lightTokensResolved: true,
    darkTokensResolved: true,
    missingLightTokens: [],
    missingDarkTokens: [],
    darkVirtualRowOverlaps: [],
    darkActionBarViolations: [],
    darkHorizontalOverflows: [],
    darkLucideIconBorderRadiusViolations: [],
    darkRoundedChildCornerClipViolations: [],
    darkKeyboardFocusViolations: [],
    parityViolations: [],
  }

  const runThemeParityPass = async () => {
    if (options.skipThemeParity || themeParity.checked) return
    await settleNumberFlows()
    themeParity.checked = true
    const docEl = document.documentElement
    const wasDark = docEl.classList.contains("dark")
    const prevThemeMode = docEl.getAttribute("data-theme-mode")
    const prevTnMode = docEl.getAttribute("data-tn-mode")

    if (!wasDark) {
      themeParity.missingLightTokens = readMissingThemeTokens(surface)
      themeParity.lightTokensResolved = themeParity.missingLightTokens.length === 0

      let lightParitySnapshot: ReturnType<typeof captureThemeParitySnapshot> | null = null
      let darkParitySnapshot: ReturnType<typeof captureThemeParitySnapshot> | null = null
      let initialParityViolations: ThemeParityViolation[] = []
      const previewViolations: ThemeParityViolation[] = []
      const previewTimeoutMs = options.htmlPreviewSettleTimeoutMs ?? HTML_PREVIEW_DEFAULT_SETTLE_TIMEOUT_MS

      const releaseFreeze = installThemeParityTransitionFreeze()
      try {
        await waitAnimationFrames(1)
        const lightPreviews = await settleHtmlPreviewsForParity(root, "light", previewTimeoutMs)
        previewViolations.push(...lightPreviews.violations)
        lightParitySnapshot = captureThemeParitySnapshot(root, surface)

        docEl.classList.add("dark")
        docEl.setAttribute("data-theme-mode", "dark")
        docEl.setAttribute("data-tn-mode", "dark")
        await waitAnimationFrames(2)

        const darkPreviews = await settleHtmlPreviewsForParity(root, "dark", previewTimeoutMs, lightPreviews.tracked)
        previewViolations.push(...darkPreviews.violations)
        darkParitySnapshot = captureThemeParitySnapshot(root, surface)

        if (lightPreviews.violations.length === 0 && darkPreviews.violations.length === 0) {
          previewViolations.push(
            ...checkHtmlPreviewOverlayContinuity(lightPreviews, darkPreviews, lightParitySnapshot, darkParitySnapshot),
          )
        }

        initialParityViolations = [
          ...previewViolations,
          ...compareThemeParitySnapshots(lightParitySnapshot, darkParitySnapshot),
        ]
      } finally {
        releaseFreeze()
      }

      themeParity.missingDarkTokens = readMissingThemeTokens(surface)
      themeParity.darkTokensResolved = themeParity.missingDarkTokens.length === 0
      themeParity.darkVirtualRowOverlaps = checkVirtualRowOverlaps(root, "theme:dark")
      themeParity.darkActionBarViolations = checkActionBarBounds(root, "theme:dark")
      if (!options.skipLucideIconBorderRadiusCheck) {
        themeParity.darkLucideIconBorderRadiusViolations = checkLucideIconBorderRadius(root, "theme:dark")
      }
      if (!options.skipRoundedChildCornerClipCheck) {
        await settleOpenPopupAnimations(root)
        themeParity.darkRoundedChildCornerClipViolations = checkRoundedChildCornerClipping(root, "theme:dark")
      }
      if (!options.skipKeyboardFocusGeometryCheck) {
        const darkFocusAudit = await checkKeyboardFocusGeometry(root, "theme:dark", {
          primeKeyboardFocus: options.primeKeyboardFocus,
          maxSamples: options.maxKeyboardFocusSamples ?? 200,
        })
        themeParity.darkKeyboardFocusViolations = darkFocusAudit.violations
      }
      if (!options.skipHorizontalOverflowCheck) {
        const darkOverflow = checkRootHorizontalOverflow("theme:dark", root)
        if (darkOverflow) themeParity.darkHorizontalOverflows.push(darkOverflow)
      }

      const needsReversibilityCheck = initialParityViolations.some(
        (v) => v.kind === "layout-size" || v.kind === "opacity",
      )
      const releaseRestoreFreeze = needsReversibilityCheck ? installThemeParityTransitionFreeze() : null
      try {
        docEl.classList.remove("dark")
        if (prevThemeMode === null) docEl.removeAttribute("data-theme-mode")
        else docEl.setAttribute("data-theme-mode", prevThemeMode)
        if (prevTnMode === null) docEl.removeAttribute("data-tn-mode")
        else docEl.setAttribute("data-tn-mode", prevTnMode)
        await waitAnimationFrames(needsReversibilityCheck ? 2 : 1)

        if (needsReversibilityCheck && lightParitySnapshot && darkParitySnapshot) {
          const lightAfterRestore = captureThemeParitySnapshot(root, surface)
          themeParity.parityViolations = [
            ...previewViolations,
            ...compareThemeParitySnapshots(
              lightParitySnapshot,
              darkParitySnapshot,
              lightAfterRestore,
            ),
          ]
        } else {
          themeParity.parityViolations = initialParityViolations
        }
      } finally {
        releaseRestoreFreeze?.()
      }
    } else {
      themeParity.missingDarkTokens = readMissingThemeTokens(surface)
      themeParity.darkTokensResolved = themeParity.missingDarkTokens.length === 0
    }
  }

  const perturbationStart = performance.now()
  const fontsReady = typeof document !== "undefined" ? (document.fonts as FontFaceSet | undefined)?.ready : undefined
  if (fontsReady !== undefined) {
    let fontsTimeoutId: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      fontsReady.catch(() => undefined),
      new Promise<void>((resolve) => {
        fontsTimeoutId = setTimeout(resolve, 2_500)
      }),
    ]).finally(() => {
      if (fontsTimeoutId !== undefined) clearTimeout(fontsTimeoutId)
    })
  }
  await waitAnimationFrames(2)
  await inspectStage("baseline", true)
  if (window.innerWidth < 640) {
    runMobileTouchChecks("baseline")
  }

  let themePackParityChecked = false
  const runThemePackParityPass = async (stage: string) => {
    if (!options.enforceThemePackParityAudit || options.skipThemePackParityAudit || themePackParityChecked) return
    themePackParityChecked = true
    themePackParityViolations.push(...(await checkThemePackParity(root, surface, stage)))
  }

  // If a non-modal popup (DropdownMenu / Select / ContextMenu / Popover) is open at baseline,
  // run the Light-vs-Dark parity & dark corner-clipping pass BEFORE viewport resize perturbations
  // (since Base UI menus/selects intentionally close on window resize).
  if (hasVisibleOpenPopupOverlay(root)) {
    await runThemeParityPass()
    await runThemePackParityPass("baseline")
  }

  const initialWidth = options.initialViewport?.width ?? window.innerWidth
  const initialHeight = options.initialViewport?.height ?? window.innerHeight

  if (options.setViewport && !options.skipViewportPerturbations) {
    const widths = options.perturbationWidths ?? [820, 390]
    for (const width of widths) {
      if (Math.abs(width - initialWidth) < 8) continue
      const targetHeight = width <= 420 ? 844 : initialHeight
      await options.setViewport(width, targetHeight)
      await settleViewportLayout(root, width)
      const stageLabel = `viewport:${width}x${targetHeight}`
      await inspectStage(stageLabel, false)
      if (width <= 420) {
        runMobileTouchChecks(stageLabel)
        await runThemePackParityPass(stageLabel)
      }
    }
    await options.setViewport(initialWidth, initialHeight)
    await settleViewportLayout(root, initialWidth)
    await inspectStage("viewport:restore", false)
  }

  for (const scroller of findScrollableRoots(root)) {
    const originalTop = scroller.scrollTop
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    if (maxScroll > 20) {
      for (const [label, target] of [
        ["scroll:top", 0],
        ["scroll:mid", Math.floor(maxScroll / 2)],
        ["scroll:bottom", maxScroll],
      ] as const) {
        scroller.scrollTop = target
        scroller.dispatchEvent(new Event("scroll"))
        await waitAnimationFrames(2)
        await inspectStage(label, false)
      }
      scroller.scrollTop = originalTop
      scroller.dispatchEvent(new Event("scroll"))
      await waitAnimationFrames(2)
    }
  }

  await settleNumberFlows()

  for (const target of findVisibilityToggleTargets(root)) {
    const prevDisplay = target.style.display
    target.style.display = "none"
    await waitAnimationFrames(2)
    target.style.display = prevDisplay
    await waitAnimationFrames(3)
    await inspectStage("visibility:restore", false)
  }

  await runThemeParityPass()
  await runThemePackParityPass("baseline")

  const perturbationDurationMs = performance.now() - perturbationStart
  const domNodeCount = root.querySelectorAll("*").length
  const runtime = options.runtimeCollector?.snapshot() ?? {
    pageErrors: [],
    unhandledRejections: [],
    consoleErrors: [],
    failedAssetResponses: [],
  }
  const performanceMetrics = options.performanceCollector?.snapshot(
    options.mountDurationMs ?? 0,
    perturbationDurationMs,
    domNodeCount,
    null,
  ) ?? {
    cls: 0,
    longTaskCount: 0,
    maxLongTaskMs: 0,
    mountDurationMs: Math.round((options.mountDurationMs ?? 0) * 10) / 10,
    perturbationDurationMs: Math.round(perturbationDurationMs * 10) / 10,
    domNodeCount,
    domNodeDeltaAfterUnmount: null,
  }

  return {
    storyId: options.storyId ?? "",
    title: options.title ?? "",
    name: options.name ?? "",
    theme: options.theme ?? "light",
    geometry: {
      stagesChecked,
      virtualRowOverlaps,
      actionBarViolations,
      horizontalOverflows,
      brokenImages,
      hitTestOcclusions,
      hitTestSampled,
      lucideIconBorderRadiusViolations,
      roundedChildCornerClipViolations,
      keyboardFocusViolations,
      keyboardFocusSampled,
      keyboardFocusVisibleMatched,
      touchTargetViolations,
      touchTargetSampled,
      inputFontSampled,
      themePackParityViolations,
      layoutParityViolations,
    },
    runtime,
    performance: performanceMetrics,
    themeParity,
  }
}
