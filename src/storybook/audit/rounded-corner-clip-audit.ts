export type RoundedChildCornerClippingViolation = {
  stage: string
  targetTag: string
  targetRole: string | null
  targetTestId: string | null
  targetSlot: string | null
  targetLabel: string
  targetHighlighted: boolean
  targetBorderRadius: string
  insetHighlightSummary: string | null
  ancestorTag: string
  ancestorTestId: string | null
  ancestorSlot: string | null
  ancestorBorderRadius: string
  ancestorOverflow: string
  maxClipDepthPx: number
  clippedCorners: string[]
  detail: string
}

export type FocusAuditQueryRoot = {
  querySelector<E extends Element = Element>(selectors: string): E | null
  querySelectorAll<E extends Element = Element>(selectors: string): NodeListOf<E>
}

type ParsedBoxShadowLayer = {
  inset: boolean
  offsetX: number
  offsetY: number
  blur: number
  spread: number
  color: string
  alpha: number
  signature: string
}

type CornerRadii = {
  tl: number
  tr: number
  br: number
  bl: number
}

type CornerAxisRadii = {
  rx: number
  ry: number
}

type EllipticalCornerRadii = {
  tl: CornerAxisRadii
  tr: CornerAxisRadii
  br: CornerAxisRadii
  bl: CornerAxisRadii
}

type CornerArcClipFinding = {
  ancestor: HTMLElement
  ancestorStyle: CSSStyleDeclaration
  maxClipDepthPx: number
  clippedCorners: string[]
}

const ROUNDED_CHOICE_ITEM_SELECTOR = [
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  "[data-highlighted]",
].join(", ")

export const MODAL_OVERLAY_SELECTORS = [
  '[role="dialog"][data-open]',
  '[role="alertdialog"][data-open]',
  '[data-slot="dialog-content"]',
  '[data-slot="sheet-content"]',
  '[data-slot="drawer-content"]',
].join(", ")

export const NON_MODAL_POPUP_SELECTORS = [
  '[role="menu"]',
  '[role="listbox"]',
  '[data-slot="dropdown-menu-content"]',
  '[data-slot="dropdown-menu-sub-content"]',
  '[data-slot="context-menu-content"]',
  '[data-slot="context-menu-sub-content"]',
  '[data-slot="select-content"]',
  '[data-slot="popover-content"]',
  '[data-slot="composer-suggestion-popup"]',
].join(", ")

const POPUP_PORTAL_SELECTORS = [
  "[data-base-ui-portal]",
  MODAL_OVERLAY_SELECTORS,
  NON_MODAL_POPUP_SELECTORS,
].join(", ")

const EXCLUDED_CORNER_CLIP_TAGS = new Set(["IMG", "VIDEO", "CANVAS", "SVG"])
const EXCLUDED_CORNER_CLIP_SLOTS = new Set([
  "scroll-area",
  "scroll-area-viewport",
  "scroll-area-content",
  "scroll-area-scrollbar",
  "scroll-area-thumb",
])

const CORNER_CLIP_TOLERANCE_PX = 0.75
const QUARTER_ARC_TRIG: ReadonlyArray<readonly [number, number]> = Array.from({ length: 9 }, (_, i) => {
  const theta = (i / 8) * (Math.PI / 2)
  return [Math.cos(theta), Math.sin(theta)] as const
})

export function isElementVisible(el: Element): boolean {
  if (!el.isConnected) return false
  const style = window.getComputedStyle(el)
  if (style.display === "none" || style.visibility === "hidden" || Number.parseFloat(style.opacity) === 0) {
    return false
  }
  const rect = el.getBoundingClientRect()
  return rect.width > 0.5 && rect.height > 0.5
}

function splitTopLevelCssList(raw: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]
    if (ch === "(") depth += 1
    else if (ch === ")") depth = Math.max(0, depth - 1)
    else if (ch === "," && depth === 0) {
      const segment = raw.slice(start, i).trim()
      if (segment) parts.push(segment)
      start = i + 1
    }
  }
  const tail = raw.slice(start).trim()
  if (tail) parts.push(tail)
  return parts
}

export function parseCssColorAlpha(color: string): number {
  const trimmed = color.trim().toLowerCase()
  if (!trimmed || trimmed === "transparent" || trimmed === "none") return 0
  const rgbaMatch = trimmed.match(/^rgba\(\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*([0-9.]+%?)\s*\)$/)
  if (rgbaMatch) {
    const rawAlpha = rgbaMatch[1]!
    const parsed = Number.parseFloat(rawAlpha)
    if (!Number.isFinite(parsed)) return 1
    return rawAlpha.endsWith("%") ? parsed / 100 : parsed
  }
  const slashAlphaMatch = trimmed.match(/\/\s*([0-9.]+%?)\s*\)$/)
  if (slashAlphaMatch) {
    const rawAlpha = slashAlphaMatch[1]!
    const parsed = Number.parseFloat(rawAlpha)
    if (!Number.isFinite(parsed)) return 1
    return rawAlpha.endsWith("%") ? parsed / 100 : parsed
  }
  return 1
}

export function parseBoxShadowLayers(raw: string): ParsedBoxShadowLayer[] {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === "none") return []
  const layers: ParsedBoxShadowLayer[] = []
  for (const part of splitTopLevelCssList(trimmed)) {
    const inset = /(?:^|\s)inset(?:\s|$)/i.test(part)
    const withoutInset = part.replace(/(?:^|\s)inset(?:\s|$)/gi, " ").trim()
    let color = ""
    let rest = withoutInset
    const fnColorMatch = withoutInset.match(/^(?:rgba?|hsla?|oklch|oklab|lab|lch|color)\([^)]*\)/i)
    if (fnColorMatch) {
      color = fnColorMatch[0]
      rest = withoutInset.slice(color.length).trim()
    } else {
      const trailingFnColorMatch = withoutInset.match(/(?:rgba?|hsla?|oklch|oklab|lab|lch|color)\([^)]*\)$/i)
      if (trailingFnColorMatch) {
        color = trailingFnColorMatch[0]
        rest = withoutInset.slice(0, withoutInset.length - color.length).trim()
      } else {
        const tokens = withoutInset.split(/\s+/)
        const lengthTokens: string[] = []
        const colorTokens: string[] = []
        for (const token of tokens) {
          if (/^-?(?:\d+\.?\d*|\.\d+)(?:px)?$/i.test(token)) lengthTokens.push(token)
          else colorTokens.push(token)
        }
        color = colorTokens.join(" ")
        rest = lengthTokens.join(" ")
      }
    }
    const lengths = rest
      .split(/\s+/)
      .filter(Boolean)
      .map((token) => Number.parseFloat(token))
      .filter((n) => Number.isFinite(n))
    if (lengths.length < 2) continue
    const offsetX = lengths[0] ?? 0
    const offsetY = lengths[1] ?? 0
    const blur = lengths[2] ?? 0
    const spread = lengths[3] ?? 0
    const alpha = color ? parseCssColorAlpha(color) : 1
    layers.push({
      inset,
      offsetX,
      offsetY,
      blur,
      spread,
      color,
      alpha,
      signature: `${inset ? "in" : "out"}:${offsetX}:${offsetY}:${blur}:${spread}:${color}`,
    })
  }
  return layers
}

function parseCornerAxisRadii(raw: string, width: number, height: number): CornerAxisRadii {
  if (!raw) return { rx: 0, ry: 0 }
  const tokens = raw.trim().split(/\s+/)
  const parseToken = (token: string, refDim: number): number => {
    const val = Number.parseFloat(token)
    if (!Number.isFinite(val) || val <= 0) return 0
    return token.endsWith("%") ? (val / 100) * refDim : val
  }
  const rx = parseToken(tokens[0] ?? "0", width)
  const ry = tokens.length > 1 ? parseToken(tokens[1] ?? "0", height) : rx
  return { rx, ry }
}

function readEllipticalCornerRadii(style: CSSStyleDeclaration, rect: DOMRect): EllipticalCornerRadii {
  const tl = parseCornerAxisRadii(style.borderTopLeftRadius, rect.width, rect.height)
  const tr = parseCornerAxisRadii(style.borderTopRightRadius, rect.width, rect.height)
  const br = parseCornerAxisRadii(style.borderBottomRightRadius, rect.width, rect.height)
  const bl = parseCornerAxisRadii(style.borderBottomLeftRadius, rect.width, rect.height)

  // CSS Backgrounds & Borders Level 3 §5.5 overlapping-curve reduction factor.
  let scale = 1
  const topSum = tl.rx + tr.rx
  const bottomSum = bl.rx + br.rx
  const leftSum = tl.ry + bl.ry
  const rightSum = tr.ry + br.ry
  if (topSum > 0) scale = Math.min(scale, rect.width / topSum)
  if (bottomSum > 0) scale = Math.min(scale, rect.width / bottomSum)
  if (leftSum > 0) scale = Math.min(scale, rect.height / leftSum)
  if (rightSum > 0) scale = Math.min(scale, rect.height / rightSum)

  if (scale < 1) {
    return {
      tl: { rx: tl.rx * scale, ry: tl.ry * scale },
      tr: { rx: tr.rx * scale, ry: tr.ry * scale },
      br: { rx: br.rx * scale, ry: br.ry * scale },
      bl: { rx: bl.rx * scale, ry: bl.ry * scale },
    }
  }
  return { tl, tr, br, bl }
}

export function readCornerRadii(style: CSSStyleDeclaration, rect: DOMRect): CornerRadii {
  const elliptical = readEllipticalCornerRadii(style, rect)
  return {
    tl: Math.max(elliptical.tl.rx, elliptical.tl.ry),
    tr: Math.max(elliptical.tr.rx, elliptical.tr.ry),
    br: Math.max(elliptical.br.rx, elliptical.br.ry),
    bl: Math.max(elliptical.bl.rx, elliptical.bl.ry),
  }
}

export function formatCornerRadii(style: CSSStyleDeclaration): string {
  return style.borderRadius || `${style.borderTopLeftRadius} ${style.borderTopRightRadius} ${style.borderBottomRightRadius} ${style.borderBottomLeftRadius}`
}

export function describeElementLabel(el: HTMLElement): string {
  const raw =
    el.getAttribute("aria-label")
    || el.getAttribute("title")
    || el.getAttribute("placeholder")
    || el.textContent
    || ""
  return raw.replace(/\s+/g, " ").trim().slice(0, 60)
}

function createsContainingBlockForFixed(style: CSSStyleDeclaration): boolean {
  const extended = style as CSSStyleDeclaration & {
    backdropFilter?: string
    translate?: string
    scale?: string
    rotate?: string
  }
  if (
    style.transform !== "none"
    || (extended.translate && extended.translate !== "none")
    || (extended.scale && extended.scale !== "none")
    || (extended.rotate && extended.rotate !== "none")
    || style.filter !== "none"
    || style.perspective !== "none"
  ) {
    return true
  }
  if (extended.backdropFilter && extended.backdropFilter !== "none") return true
  const contain = style.contain || ""
  if (/\b(?:paint|layout|strict|content)\b/.test(contain)) return true
  const willChange = style.willChange || ""
  if (/\b(?:transform|translate|scale|rotate|filter|perspective|backdrop-filter)\b/.test(willChange)) return true
  return false
}

export function getClippingChainAncestors(el: HTMLElement): HTMLElement[] {
  const ancestors: HTMLElement[] = []
  let needFixedContainingBlock = window.getComputedStyle(el).position === "fixed"
  let needPositionedContainingBlock = window.getComputedStyle(el).position === "absolute"
  let current = el.parentElement
  while (current && current !== document.body && current !== document.documentElement) {
    const style = window.getComputedStyle(current)
    if (needFixedContainingBlock) {
      if (createsContainingBlockForFixed(style)) {
        needFixedContainingBlock = false
        ancestors.push(current)
      }
    } else if (needPositionedContainingBlock) {
      if (style.position !== "static" || createsContainingBlockForFixed(style)) {
        needPositionedContainingBlock = false
        ancestors.push(current)
      }
    } else {
      ancestors.push(current)
    }
    if (!needFixedContainingBlock && !needPositionedContainingBlock) {
      if (style.position === "fixed") needFixedContainingBlock = true
      else if (style.position === "absolute") needPositionedContainingBlock = true
    }
    current = current.parentElement
  }
  return ancestors
}

function isOverflowClippingValue(overflow: string): boolean {
  return overflow === "hidden" || overflow === "clip" || overflow === "auto" || overflow === "scroll"
}

export function shouldIncludeDocumentPortals(root: FocusAuditQueryRoot): boolean {
  if (typeof document === "undefined") return false
  if (root instanceof HTMLElement && root.id === "audit-probe-test-host") return false
  return true
}

function isAttachedNonHiddenOverlay(el: Element): boolean {
  if (!el.isConnected) return false
  if (isClosingOrHiddenOverlay(el)) return false
  const style = window.getComputedStyle(el)
  return style.display !== "none" && style.visibility !== "hidden"
}

export function isClosingOrHiddenOverlay(el: Element): boolean {
  return Boolean(el.closest('[data-closed], [data-ending-style], [inert], [aria-hidden="true"]'))
}

function collectCornerClipRoots(root: FocusAuditQueryRoot, includeDocumentPortals: boolean): FocusAuditQueryRoot[] {
  const roots: FocusAuditQueryRoot[] = [root]
  if (!includeDocumentPortals || typeof document === "undefined") return roots
  const seen = new Set<unknown>(roots)
  for (const portal of document.querySelectorAll<HTMLElement>(POPUP_PORTAL_SELECTORS)) {
    if (seen.has(portal)) continue
    if (!isElementVisible(portal) || isClosingOrHiddenOverlay(portal)) continue
    seen.add(portal)
    roots.push(portal)
  }
  return roots
}

export function isCompletelyClippedByAnyOverflowAncestor(
  el: HTMLElement,
  rect: DOMRect,
  clipsAxis: (overflow: string) => boolean = isOverflowClippingValue,
): boolean {
  let visibleLeft = rect.left
  let visibleRight = rect.right
  let visibleTop = rect.top
  let visibleBottom = rect.bottom
  for (const anc of getClippingChainAncestors(el)) {
    const style = window.getComputedStyle(anc)
    const clipsX = clipsAxis(style.overflowX)
    const clipsY = clipsAxis(style.overflowY)
    if (!clipsX && !clipsY) continue
    const ancRect = anc.getBoundingClientRect()
    if (clipsX) {
      const borderL = Number.parseFloat(style.borderLeftWidth) || 0
      const borderR = Number.parseFloat(style.borderRightWidth) || 0
      visibleLeft = Math.max(visibleLeft, ancRect.left + borderL)
      visibleRight = Math.min(visibleRight, ancRect.right - borderR)
    }
    if (clipsY) {
      const borderT = Number.parseFloat(style.borderTopWidth) || 0
      const borderB = Number.parseFloat(style.borderBottomWidth) || 0
      visibleTop = Math.max(visibleTop, ancRect.top + borderT)
      visibleBottom = Math.min(visibleBottom, ancRect.bottom - borderB)
    }
    if (visibleRight - visibleLeft <= 1 || visibleBottom - visibleTop <= 1) return true
  }
  return false
}

export function findRoundedCornerArcClipping(
  el: HTMLElement,
  rect: DOMRect,
  elStyle: CSSStyleDeclaration,
  outward: { top: number; right: number; bottom: number; left: number } = { top: 0, right: 0, bottom: 0, left: 0 },
): CornerArcClipFinding | null {
  const elRadii = readEllipticalCornerRadii(elStyle, rect)
  const ancestors = getClippingChainAncestors(el)

  for (const anc of ancestors) {
    const ancStyle = window.getComputedStyle(anc)
    const clipsX = isOverflowClippingValue(ancStyle.overflowX)
    const clipsY = isOverflowClippingValue(ancStyle.overflowY)
    if (!clipsX || !clipsY) continue

    const ancRect = anc.getBoundingClientRect()
    if (ancRect.width <= 0.5 || ancRect.height <= 0.5) continue
    const ancRadii = readEllipticalCornerRadii(ancStyle, ancRect)
    if (
      Math.max(
        ancRadii.tl.rx,
        ancRadii.tl.ry,
        ancRadii.tr.rx,
        ancRadii.tr.ry,
        ancRadii.br.rx,
        ancRadii.br.ry,
        ancRadii.bl.rx,
        ancRadii.bl.ry,
      ) < 2
    ) {
      continue
    }

    const bL = Number.parseFloat(ancStyle.borderLeftWidth) || 0
    const bR = Number.parseFloat(ancStyle.borderRightWidth) || 0
    const bT = Number.parseFloat(ancStyle.borderTopWidth) || 0
    const bB = Number.parseFloat(ancStyle.borderBottomWidth) || 0
    const rawClipMargin = Number.parseFloat(
      (ancStyle as CSSStyleDeclaration & { overflowClipMargin?: string }).overflowClipMargin || "0",
    )
    const clipMargin = Number.isFinite(rawClipMargin) && rawClipMargin > 0 ? rawClipMargin : 0
    const marginX = ancStyle.overflowX === "clip" ? clipMargin : 0
    const marginY = ancStyle.overflowY === "clip" ? clipMargin : 0

    const clipLeft = ancRect.left + bL - marginX
    const clipRight = ancRect.right - bR + marginX
    const clipTop = ancRect.top + bT - marginY
    const clipBottom = ancRect.bottom - bB + marginY

    // Skip if element does not visibly intersect ancestor's clipping box.
    if (
      rect.right <= clipLeft + 1
      || rect.left >= clipRight - 1
      || rect.bottom <= clipTop + 1
      || rect.top >= clipBottom - 1
    ) {
      continue
    }

    const corners: Array<{
      name: "TL" | "TR" | "BR" | "BL"
      childR: CornerAxisRadii
      ancInnerX: number
      ancInnerY: number
      rawDx: number
      rawDy: number
      outX: number
      outY: number
    }> = [
      {
        name: "TL",
        childR: elRadii.tl,
        ancInnerX: Math.max(0, ancRadii.tl.rx - bL + marginX),
        ancInnerY: Math.max(0, ancRadii.tl.ry - bT + marginY),
        rawDx: rect.left - clipLeft,
        rawDy: rect.top - clipTop,
        outX: outward.left,
        outY: outward.top,
      },
      {
        name: "TR",
        childR: elRadii.tr,
        ancInnerX: Math.max(0, ancRadii.tr.rx - bR + marginX),
        ancInnerY: Math.max(0, ancRadii.tr.ry - bT + marginY),
        rawDx: clipRight - rect.right,
        rawDy: rect.top - clipTop,
        outX: outward.right,
        outY: outward.top,
      },
      {
        name: "BR",
        childR: elRadii.br,
        ancInnerX: Math.max(0, ancRadii.br.rx - bR + marginX),
        ancInnerY: Math.max(0, ancRadii.br.ry - bB + marginY),
        rawDx: clipRight - rect.right,
        rawDy: clipBottom - rect.bottom,
        outX: outward.right,
        outY: outward.bottom,
      },
      {
        name: "BL",
        childR: elRadii.bl,
        ancInnerX: Math.max(0, ancRadii.bl.rx - bL + marginX),
        ancInnerY: Math.max(0, ancRadii.bl.ry - bB + marginY),
        rawDx: rect.left - clipLeft,
        rawDy: clipBottom - rect.bottom,
        outX: outward.left,
        outY: outward.bottom,
      },
    ]

    const clippedCorners: string[] = []
    let maxClipDepthPx = 0

    for (const c of corners) {
      // Non-rounded child corners (e.g. intentional flush full-bleed headers/footers) are excluded.
      if (c.childR.rx <= 0.5 || c.childR.ry <= 0.5) continue
      // CSS §5.3: if either inner axis is zero (or negligible), ancestor corner is sharp.
      if (c.ancInnerX < 2 || c.ancInnerY < 2) continue
      // Evaluate scrolled-past guard against UNEXPANDED child border-box so items scrolled
      // past a straight viewport edge are skipped, while outward rings on flush items are kept.
      if (c.rawDx < -1.0 || c.rawDy < -1.0) continue

      const dx = c.rawDx - c.outX
      const dy = c.rawDy - c.outY
      const cx = c.childR.rx + c.outX
      const cy = c.childR.ry + c.outY
      const hasOutwardExpansion = c.outX > 0.5 || c.outY > 0.5

      let cornerMaxDepth = 0
      for (const [cosT, sinT] of QUARTER_ARC_TRIG) {
        const u = dx + cx * (1 - cosT)
        const v = dy + cy * (1 - sinT)
        if (u >= c.ancInnerX || v >= c.ancInnerY) continue
        if (!hasOutwardExpansion && (u < -1.0 || v < -1.0)) continue
        const nx = (c.ancInnerX - u) / c.ancInnerX
        const ny = (c.ancInnerY - v) / c.ancInnerY
        const rho = Math.hypot(nx, ny)
        if (rho > 1) {
          const depth = (1 - 1 / rho) * Math.hypot(c.ancInnerX - u, c.ancInnerY - v)
          if (depth > cornerMaxDepth) cornerMaxDepth = depth
        }
      }

      if (cornerMaxDepth > CORNER_CLIP_TOLERANCE_PX) {
        const roundedDepth = Math.round(cornerMaxDepth * 100) / 100
        if (roundedDepth > maxClipDepthPx) maxClipDepthPx = roundedDepth
        const childLabel = Math.abs(cx - cy) < 0.1
          ? `${Math.round(cx * 10) / 10}px`
          : `${Math.round(cx * 10) / 10}x${Math.round(cy * 10) / 10}px`
        const ancLabel = Math.abs(c.ancInnerX - c.ancInnerY) < 0.1
          ? `${Math.round(c.ancInnerX * 10) / 10}px`
          : `${Math.round(c.ancInnerX * 10) / 10}x${Math.round(c.ancInnerY * 10) / 10}px`
        clippedCorners.push(
          `${c.name}(childR=${childLabel},ancInnerR=${ancLabel},dx=${Math.round(c.rawDx)},dy=${Math.round(c.rawDy)},clip=${roundedDepth}px)`,
        )
      }
    }

    if (clippedCorners.length > 0) {
      return {
        ancestor: anc,
        ancestorStyle: ancStyle,
        maxClipDepthPx,
        clippedCorners,
      }
    }
  }

  return null
}

export function hasVisibleOpenPopupOverlay(root: FocusAuditQueryRoot): boolean {
  if (!shouldIncludeDocumentPortals(root) || typeof document === "undefined") return false
  return Array.from(document.querySelectorAll<HTMLElement>(NON_MODAL_POPUP_SELECTORS)).some(
    (el) => isElementVisible(el) && !isClosingOrHiddenOverlay(el),
  )
}

export async function settleOpenPopupAnimations(
  root: FocusAuditQueryRoot,
  options: { includeDocumentPortals?: boolean; maxWaitMs?: number } = {},
): Promise<void> {
  const includePortals = options.includeDocumentPortals ?? shouldIncludeDocumentPortals(root)
  const maxWaitMs = options.maxWaitMs ?? 500
  const targets = new Set<Element>()
  const addTargetsFrom = (scope: FocusAuditQueryRoot) => {
    for (const el of scope.querySelectorAll<HTMLElement>(
      `[data-alook-popup-motion][data-open], [data-alook-dialog-motion], ${POPUP_PORTAL_SELECTORS}`,
    )) {
      if (isAttachedNonHiddenOverlay(el)) {
        targets.add(el)
      }
    }
  }
  addTargetsFrom(root)
  if (includePortals && typeof document !== "undefined") {
    addTargetsFrom(document)
  }
  if (targets.size === 0) return

  const finiteAnimations: Animation[] = []
  const seen = new Set<Animation>()
  for (const el of targets) {
    if (typeof el.getAnimations !== "function") continue
    for (const anim of el.getAnimations({ subtree: true })) {
      if (seen.has(anim)) continue
      seen.add(anim)
      if (anim.playState === "finished" || anim.playState === "idle") continue
      const timing = anim.effect?.getComputedTiming()
      if (!timing || timing.iterations === Infinity) continue
      const duration = typeof timing.duration === "number" ? timing.duration : 0
      if (duration > 0 && duration <= 2_000) {
        finiteAnimations.push(anim)
      }
    }
  }
  if (finiteAnimations.length === 0) return

  let timeoutId: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.allSettled(finiteAnimations.map((anim) => anim.finished)),
    new Promise<void>((resolve) => {
      timeoutId = setTimeout(resolve, maxWaitMs)
    }),
  ]).finally(() => {
    if (timeoutId !== undefined) clearTimeout(timeoutId)
  })
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
}

export function checkRoundedChildCornerClipping(
  root: FocusAuditQueryRoot,
  stage: string,
  options: { includeDocumentPortals?: boolean } = {},
): RoundedChildCornerClippingViolation[] {
  const includePortals = options.includeDocumentPortals ?? shouldIncludeDocumentPortals(root)
  const searchRoots = collectCornerClipRoots(root, includePortals)
  const candidates = new Set<HTMLElement>()

  for (const scope of searchRoots) {
    if (scope instanceof HTMLElement && scope.matches(ROUNDED_CHOICE_ITEM_SELECTOR)) {
      candidates.add(scope)
    }
    for (const el of scope.querySelectorAll<HTMLElement>(ROUNDED_CHOICE_ITEM_SELECTOR)) {
      candidates.add(el)
    }
  }

  const violations: RoundedChildCornerClippingViolation[] = []
  for (const el of candidates) {
    if (EXCLUDED_CORNER_CLIP_TAGS.has(el.tagName)) continue
    const targetSlot = el.getAttribute("data-slot")
    if (targetSlot && EXCLUDED_CORNER_CLIP_SLOTS.has(targetSlot)) continue
    if (!isElementVisible(el) || isClosingOrHiddenOverlay(el)) continue

    const rect = el.getBoundingClientRect()
    if (rect.width < 4 || rect.height < 4) continue
    if (isCompletelyClippedByAnyOverflowAncestor(el, rect)) continue

    const elStyle = window.getComputedStyle(el)
    const finding = findRoundedCornerArcClipping(el, rect, elStyle)
    if (!finding) continue

    const insetLayers = parseBoxShadowLayers(elStyle.boxShadow).filter(
      (layer) => layer.inset && layer.alpha > 0.01,
    )
    const insetHighlightSummary = insetLayers.length > 0
      ? insetLayers
          .map((l) => `inset(${l.offsetX}px ${l.offsetY}px ${l.blur}px ${l.spread}px)`)
          .join(" + ")
      : null
    const targetHighlighted = el.hasAttribute("data-highlighted") || el.getAttribute("aria-selected") === "true"

    violations.push({
      stage,
      targetTag: el.tagName.toLowerCase(),
      targetRole: el.getAttribute("role"),
      targetTestId: el.getAttribute("data-testid"),
      targetSlot,
      targetLabel: describeElementLabel(el),
      targetHighlighted,
      targetBorderRadius: formatCornerRadii(elStyle),
      insetHighlightSummary,
      ancestorTag: finding.ancestor.tagName.toLowerCase(),
      ancestorTestId: finding.ancestor.getAttribute("data-testid"),
      ancestorSlot: finding.ancestor.getAttribute("data-slot"),
      ancestorBorderRadius: formatCornerRadii(finding.ancestorStyle),
      ancestorOverflow: `${finding.ancestorStyle.overflowX}/${finding.ancestorStyle.overflowY}`,
      maxClipDepthPx: finding.maxClipDepthPx,
      clippedCorners: finding.clippedCorners,
      detail: `rounded child clipped on ${finding.clippedCorners.join(", ")} by ${finding.ancestor.tagName.toLowerCase()}${finding.ancestor.getAttribute("data-slot") ? `[data-slot="${finding.ancestor.getAttribute("data-slot")}"]` : ""} overflow(${finding.ancestorStyle.overflowX}/${finding.ancestorStyle.overflowY})${insetHighlightSummary ? ` [${insetHighlightSummary}]` : ""}`,
    })
  }

  return violations
}
