export type KeyboardFocusGeometryViolationKind =
  | "square-focus-ring-in-rounded-parent"
  | "focus-ring-clipped-by-overflow"
  | "raw-browser-outline-auto"

export type KeyboardFocusGeometryViolation = {
  stage: string
  kind: KeyboardFocusGeometryViolationKind
  targetTag: string
  targetTestId: string | null
  targetSlot: string | null
  targetLabel: string
  targetBorderRadius: string
  focusRingSummary: string
  ancestorTag: string | null
  ancestorTestId: string | null
  ancestorSlot: string | null
  ancestorBorderRadius: string | null
  ancestorOverflow: string | null
  detail: string
}

export type KeyboardFocusPrimer = () => Promise<void>

type FocusAuditQueryRoot = {
  querySelector<E extends Element = Element>(selectors: string): E | null
  querySelectorAll<E extends Element = Element>(selectors: string): NodeListOf<E>
}

const KEYBOARD_FOCUSABLE_SELECTOR = [
  "button:not(:disabled)",
  "a[href]",
  'input:not(:disabled):not([type="hidden"])',
  "textarea:not(:disabled)",
  "select:not(:disabled)",
  "summary",
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(", ")

const ROUNDED_CARD_SLOTS = new Set([
  "card",
  "dialog-content",
  "alert-dialog-content",
  "popover-content",
  "sheet-content",
  "drawer-content",
  "dropdown-menu-content",
  "context-menu-content",
  "select-content",
])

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

function isElementVisible(el: Element): boolean {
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

function parseCssColorAlpha(color: string): number {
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

function parseBoxShadowLayers(raw: string): ParsedBoxShadowLayer[] {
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

function parseSingleCornerRadiusPx(raw: string, width: number, height: number): number {
  if (!raw) return 0
  const tokens = raw.trim().split(/\s+/)
  const parseToken = (token: string, refDim: number): number => {
    const val = Number.parseFloat(token)
    if (!Number.isFinite(val) || val <= 0) return 0
    return token.endsWith("%") ? (val / 100) * refDim : val
  }
  const rx = parseToken(tokens[0] ?? "0", width)
  const ry = tokens.length > 1 ? parseToken(tokens[1] ?? "0", height) : rx
  return Math.min(Math.max(rx, ry), width / 2, height / 2)
}

function readCornerRadii(style: CSSStyleDeclaration, rect: DOMRect): CornerRadii {
  return {
    tl: parseSingleCornerRadiusPx(style.borderTopLeftRadius, rect.width, rect.height),
    tr: parseSingleCornerRadiusPx(style.borderTopRightRadius, rect.width, rect.height),
    br: parseSingleCornerRadiusPx(style.borderBottomRightRadius, rect.width, rect.height),
    bl: parseSingleCornerRadiusPx(style.borderBottomLeftRadius, rect.width, rect.height),
  }
}

function formatCornerRadii(style: CSSStyleDeclaration): string {
  return style.borderRadius || `${style.borderTopLeftRadius} ${style.borderTopRightRadius} ${style.borderBottomRightRadius} ${style.borderBottomLeftRadius}`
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

function getClippingChainAncestors(el: HTMLElement): HTMLElement[] {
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

function isCompletelyClippedByOverflowAncestor(el: HTMLElement, rect: DOMRect): boolean {
  let visibleLeft = rect.left
  let visibleRight = rect.right
  let visibleTop = rect.top
  let visibleBottom = rect.bottom
  for (const anc of getClippingChainAncestors(el)) {
    const style = window.getComputedStyle(anc)
    const clipsX = style.overflowX === "hidden" || style.overflowX === "clip"
    const clipsY = style.overflowY === "hidden" || style.overflowY === "clip"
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

function describeElementLabel(el: HTMLElement): string {
  const raw =
    el.getAttribute("aria-label")
    || el.getAttribute("title")
    || el.getAttribute("placeholder")
    || el.textContent
    || ""
  return raw.replace(/\s+/g, " ").trim().slice(0, 60)
}

export async function checkKeyboardFocusGeometry(
  root: FocusAuditQueryRoot,
  stage: string,
  options: {
    primeKeyboardFocus?: KeyboardFocusPrimer
    maxSamples?: number
  } = {},
): Promise<{
  sampled: number
  focusVisibleMatched: number
  violations: KeyboardFocusGeometryViolation[]
}> {
  const maxSamples = options.maxSamples ?? 200
  const activeModal = Array.from(
    document.querySelectorAll<HTMLElement>(
      '[role="dialog"][data-open], [role="alertdialog"][data-open], [data-slot="dialog-content"], [data-slot="sheet-content"], [data-slot="drawer-content"]',
    ),
  ).find(isElementVisible)
  const searchScope: FocusAuditQueryRoot = activeModal ?? root
  const candidates = Array.from(searchScope.querySelectorAll<HTMLElement>(KEYBOARD_FOCUSABLE_SELECTOR))
  const violations: KeyboardFocusGeometryViolation[] = []
  let sampled = 0
  let focusVisibleMatched = 0

  const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null
  if (prevActive && prevActive !== document.body && prevActive !== document.documentElement) {
    prevActive.blur()
  }

  const noTransitionStyle = document.createElement("style")
  noTransitionStyle.setAttribute("data-storybook-focus-audit-no-transition", "true")
  noTransitionStyle.textContent =
    "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; }"
  document.head.appendChild(noTransitionStyle)

  let keyboardPrimed = false
  const ensureKeyboardPrimed = async () => {
    if (!options.primeKeyboardFocus) return
    await options.primeKeyboardFocus()
    keyboardPrimed = true
  }

  try {
    for (const el of candidates) {
      if (sampled >= maxSamples) break
      if (!isElementVisible(el)) continue
      if (el.tabIndex < 0) continue
      if (el.getAttribute("aria-hidden") === "true") continue
      if (el.closest('[inert], [aria-hidden="true"]')) continue

      const rect = el.getBoundingClientRect()
      if (rect.width < 4 || rect.height < 4) continue
      if (isCompletelyClippedByOverflowAncestor(el, rect)) continue

      if (!keyboardPrimed && options.primeKeyboardFocus) {
        await ensureKeyboardPrimed()
      }

      if (document.activeElement === el) {
        el.blur()
      }

      const restingStyle = window.getComputedStyle(el)
      const restingOutlineStyle = restingStyle.outlineStyle
      const restingOutlineWidth = Number.parseFloat(restingStyle.outlineWidth) || 0
      const restingOutlineOffset = Number.parseFloat(restingStyle.outlineOffset) || 0
      const restingOutlineColor = restingStyle.outlineColor
      const restingShadowSigs = new Set(parseBoxShadowLayers(restingStyle.boxShadow).map((l) => l.signature))

      el.focus({ preventScroll: true })
      if (document.activeElement !== el) {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        continue
      }

      let isFocusVisible = false
      try {
        isFocusVisible = el.matches(":focus-visible")
      } catch {
        isFocusVisible = false
      }
      if (!isFocusVisible && options.primeKeyboardFocus) {
        el.blur()
        await ensureKeyboardPrimed()
        el.focus({ preventScroll: true })
        if (document.activeElement !== el) {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
          continue
        }
        try {
          isFocusVisible = el.matches(":focus-visible")
        } catch {
          isFocusVisible = false
        }
      }

      sampled += 1
      if (!isFocusVisible) {
        el.blur()
        continue
      }
      focusVisibleMatched += 1

      const focusedStyle = window.getComputedStyle(el)
      const focusedRect = el.getBoundingClientRect()
      const targetBorderRadius = formatCornerRadii(focusedStyle)
      const elRadii = readCornerRadii(focusedStyle, focusedRect)
      const targetTag = el.tagName.toLowerCase()
      const targetTestId = el.getAttribute("data-testid")
      const targetSlot = el.getAttribute("data-slot")
      const targetLabel = describeElementLabel(el)

      const outlineStyle = focusedStyle.outlineStyle
      const outlineWidth = Number.parseFloat(focusedStyle.outlineWidth) || 0
      const outlineOffset = Number.parseFloat(focusedStyle.outlineOffset) || 0
      const outlineColor = focusedStyle.outlineColor
      const outlineAlpha = parseCssColorAlpha(outlineColor)

      const isRawAutoOutline = outlineStyle === "auto" && outlineWidth > 0 && outlineAlpha > 0.01
      const outlineChangedFromResting =
        outlineStyle !== restingOutlineStyle
        || Math.abs(outlineWidth - restingOutlineWidth) > 0.1
        || Math.abs(outlineOffset - restingOutlineOffset) > 0.1
        || outlineColor !== restingOutlineColor
      const hasOutlineFocus =
        outlineStyle !== "none"
        && outlineStyle !== "hidden"
        && outlineWidth > 0
        && outlineAlpha > 0.01
        && (isRawAutoOutline || outlineChangedFromResting)

      const focusedShadows = parseBoxShadowLayers(focusedStyle.boxShadow)
      const activeFocusShadows = focusedShadows.filter(
        (layer) => layer.alpha > 0.01 && !restingShadowSigs.has(layer.signature),
      )
      const insetShadowRings = activeFocusShadows.filter((layer) => layer.inset && layer.spread >= 0.5)
      const outwardShadowRings = activeFocusShadows.filter((layer) => !layer.inset && layer.spread >= 0.5)

      let shadowOutTop = 0
      let shadowOutRight = 0
      let shadowOutBottom = 0
      let shadowOutLeft = 0
      for (const layer of outwardShadowRings) {
        shadowOutTop = Math.max(shadowOutTop, Math.max(0, layer.spread - layer.offsetY))
        shadowOutRight = Math.max(shadowOutRight, Math.max(0, layer.spread + layer.offsetX))
        shadowOutBottom = Math.max(shadowOutBottom, Math.max(0, layer.spread + layer.offsetY))
        shadowOutLeft = Math.max(shadowOutLeft, Math.max(0, layer.spread - layer.offsetX))
      }

      const outlineOutset = hasOutlineFocus ? Math.max(0, outlineOffset + outlineWidth) : 0
      const outTop = Math.max(outlineOutset, shadowOutTop)
      const outRight = Math.max(outlineOutset, shadowOutRight)
      const outBottom = Math.max(outlineOutset, shadowOutBottom)
      const outLeft = Math.max(outlineOutset, shadowOutLeft)

      const ringSummaryParts: string[] = []
      if (hasOutlineFocus) {
        ringSummaryParts.push(`outline(${outlineStyle} ${outlineWidth}px offset=${outlineOffset}px)`)
      }
      if (insetShadowRings.length > 0) {
        const maxInset = Math.max(...insetShadowRings.map((l) => l.spread))
        ringSummaryParts.push(`inset-ring(${maxInset}px)`)
      }
      if (outwardShadowRings.length > 0) {
        const maxOut = Math.max(...outwardShadowRings.map((l) => l.spread))
        ringSummaryParts.push(`outward-ring(${maxOut}px)`)
      }
      const focusRingSummary = ringSummaryParts.join(" + ") || "none"
      const hasAnyFocusRing = hasOutlineFocus || insetShadowRings.length > 0 || outwardShadowRings.length > 0

      // Rule (c): Raw browser outline-style: auto
      if (isRawAutoOutline) {
        violations.push({
          stage,
          kind: "raw-browser-outline-auto",
          targetTag,
          targetTestId,
          targetSlot,
          targetLabel,
          targetBorderRadius,
          focusRingSummary,
          ancestorTag: null,
          ancestorTestId: null,
          ancestorSlot: null,
          ancestorBorderRadius: null,
          ancestorOverflow: null,
          detail: `outline-style: auto (${outlineWidth}px ${outlineColor}, offset ${outlineOffset}px)`,
        })
      }

      const ancestors = hasAnyFocusRing ? getClippingChainAncestors(el) : []

      // Rule (a): Square border-radius: 0 focus rings inside rounded clipping/card parents
      if (hasAnyFocusRing) {
        const ringLeft = focusedRect.left - outLeft
        const ringRight = focusedRect.right + outRight
        const ringTop = focusedRect.top - outTop
        const ringBottom = focusedRect.bottom + outBottom

        for (const anc of ancestors) {
          const ancStyle = window.getComputedStyle(anc)
          const ancRect = anc.getBoundingClientRect()
          const ancRadii = readCornerRadii(ancStyle, ancRect)
          const maxAncR = Math.max(ancRadii.tl, ancRadii.tr, ancRadii.br, ancRadii.bl)
          if (maxAncR < 4) continue

          const ancClips =
            ancStyle.overflowX === "hidden"
            || ancStyle.overflowX === "clip"
            || ancStyle.overflowY === "hidden"
            || ancStyle.overflowY === "clip"
          const ancSlot = anc.getAttribute("data-slot")
          const ancIsCard = Boolean(ancSlot && ROUNDED_CARD_SLOTS.has(ancSlot))
          if (!ancClips && !ancIsCard) continue

          const bL = Number.parseFloat(ancStyle.borderLeftWidth) || 0
          const bR = Number.parseFloat(ancStyle.borderRightWidth) || 0
          const bT = Number.parseFloat(ancStyle.borderTopWidth) || 0
          const bB = Number.parseFloat(ancStyle.borderBottomWidth) || 0
          const innerLeft = ancRect.left + bL
          const innerRight = ancRect.right - bR
          const innerTop = ancRect.top + bT
          const innerBottom = ancRect.bottom - bB

          const cornerChecks: Array<{
            name: string
            elR: number
            ancInnerR: number
            dx: number
            dy: number
            outX: number
            outY: number
          }> = [
            {
              name: "TL",
              elR: elRadii.tl,
              ancInnerR: Math.max(0, ancRadii.tl - Math.max(bL, bT)),
              dx: ringLeft - innerLeft,
              dy: ringTop - innerTop,
              outX: outLeft,
              outY: outTop,
            },
            {
              name: "TR",
              elR: elRadii.tr,
              ancInnerR: Math.max(0, ancRadii.tr - Math.max(bR, bT)),
              dx: innerRight - ringRight,
              dy: ringTop - innerTop,
              outX: outRight,
              outY: outTop,
            },
            {
              name: "BR",
              elR: elRadii.br,
              ancInnerR: Math.max(0, ancRadii.br - Math.max(bR, bB)),
              dx: innerRight - ringRight,
              dy: innerBottom - ringBottom,
              outX: outRight,
              outY: outBottom,
            },
            {
              name: "BL",
              elR: elRadii.bl,
              ancInnerR: Math.max(0, ancRadii.bl - Math.max(bL, bB)),
              dx: ringLeft - innerLeft,
              dy: innerBottom - ringBottom,
              outX: outLeft,
              outY: outBottom,
            },
          ]

          const encroached: string[] = []
          for (const c of cornerChecks) {
            if (c.elR > 0.5 || c.ancInnerR < 4) continue
            if (c.dx >= c.ancInnerR - 0.5 || c.dy >= c.ancInnerR - 0.5) continue
            // Skip corners scrolled past the ancestor edge rather than sitting inside its corner arc.
            if (c.dx < -c.outX - 2 || c.dy < -c.outY - 2) continue
            if (c.dx < 0 || c.dy < 0) {
              encroached.push(`${c.name}(elR=0,parentR=${Math.round(c.ancInnerR)}px,dx=${Math.round(c.dx)},dy=${Math.round(c.dy)})`)
            } else {
              const rx = c.ancInnerR - c.dx
              const ry = c.ancInnerR - c.dy
              const threshold = Math.max(0, c.ancInnerR - 0.5)
              if (rx * rx + ry * ry > threshold * threshold) {
                encroached.push(`${c.name}(elR=0,parentR=${Math.round(c.ancInnerR)}px,dx=${Math.round(c.dx)},dy=${Math.round(c.dy)})`)
              }
            }
          }

          if (encroached.length > 0) {
            violations.push({
              stage,
              kind: "square-focus-ring-in-rounded-parent",
              targetTag,
              targetTestId,
              targetSlot,
              targetLabel,
              targetBorderRadius,
              focusRingSummary,
              ancestorTag: anc.tagName.toLowerCase(),
              ancestorTestId: anc.getAttribute("data-testid"),
              ancestorSlot: ancSlot,
              ancestorBorderRadius: formatCornerRadii(ancStyle),
              ancestorOverflow: `${ancStyle.overflowX}/${ancStyle.overflowY}`,
              detail: `square corner(s) ${encroached.join(", ")} inside rounded parent`,
            })
            break
          }
        }
      }

      // Rule (b): Focus rings (outline / outward box-shadow) clipped by overflow: hidden / clip ancestors
      if (Math.max(outTop, outRight, outBottom, outLeft) > 0.5) {
        for (const anc of ancestors) {
          const ancStyle = window.getComputedStyle(anc)
          const clipsX = ancStyle.overflowX === "hidden" || ancStyle.overflowX === "clip"
          const clipsY = ancStyle.overflowY === "hidden" || ancStyle.overflowY === "clip"
          if (!clipsX && !clipsY) continue

          const ancRect = anc.getBoundingClientRect()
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

          const clippedEdges: string[] = []
          if (clipsX && outLeft > 0.5 && focusedRect.left >= clipLeft - 1 && focusedRect.left - outLeft < clipLeft - 0.75) {
            clippedEdges.push(`left(${Math.round((clipLeft - (focusedRect.left - outLeft)) * 10) / 10}px)`)
          }
          if (clipsX && outRight > 0.5 && focusedRect.right <= clipRight + 1 && focusedRect.right + outRight > clipRight + 0.75) {
            clippedEdges.push(`right(${Math.round(((focusedRect.right + outRight) - clipRight) * 10) / 10}px)`)
          }
          if (clipsY && outTop > 0.5 && focusedRect.top >= clipTop - 1 && focusedRect.top - outTop < clipTop - 0.75) {
            clippedEdges.push(`top(${Math.round((clipTop - (focusedRect.top - outTop)) * 10) / 10}px)`)
          }
          if (clipsY && outBottom > 0.5 && focusedRect.bottom <= clipBottom + 1 && focusedRect.bottom + outBottom > clipBottom + 0.75) {
            clippedEdges.push(`bottom(${Math.round(((focusedRect.bottom + outBottom) - clipBottom) * 10) / 10}px)`)
          }

          if (clippedEdges.length > 0) {
            violations.push({
              stage,
              kind: "focus-ring-clipped-by-overflow",
              targetTag,
              targetTestId,
              targetSlot,
              targetLabel,
              targetBorderRadius,
              focusRingSummary,
              ancestorTag: anc.tagName.toLowerCase(),
              ancestorTestId: anc.getAttribute("data-testid"),
              ancestorSlot: anc.getAttribute("data-slot"),
              ancestorBorderRadius: formatCornerRadii(ancStyle),
              ancestorOverflow: `${ancStyle.overflowX}/${ancStyle.overflowY}`,
              detail: `outward focus ring clipped on ${clippedEdges.join(", ")} by overflow(${ancStyle.overflowX}/${ancStyle.overflowY})`,
            })
            break
          }
        }
      }

      el.blur()
    }
  } finally {
    noTransitionStyle.remove()
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
      document.activeElement.blur()
    }
    if (prevActive && prevActive.isConnected && prevActive !== document.body && prevActive !== document.documentElement) {
      prevActive.focus({ preventScroll: true })
    }
  }

  return { sampled, focusVisibleMatched, violations }
}
