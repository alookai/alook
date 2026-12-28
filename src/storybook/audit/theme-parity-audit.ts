export type ThemeParityViolationKind =
  | "border-width"
  | "border-radius"
  | "padding"
  | "typography"
  | "box-shadow-presence"
  | "opacity"
  | "layout-size"
  | "semantic-border-collapse"
  | "semantic-bg-collapse"
  | "html-preview-readiness"

export type ThemeParityViolation = {
  kind: ThemeParityViolationKind
  property: string
  selector: string
  lightValue: string
  darkValue: string
  detail: string
}

export type OklchColor = {
  l: number
  c: number
  h: number
  alpha: number
}

export type ElementThemeSnapshot = {
  selector: string
  visible: boolean
  isSvgGroup: boolean
  hasRunningAnimation: boolean
  isScrollbarPart: boolean
  allowDarkNeonGlow: boolean
  borderWidths: readonly [number, number, number, number]
  borderRadii: readonly [number, number, number, number]
  paddings: readonly [number, number, number, number]
  fontSize: number
  fontWeight: string
  lineHeight: string
  hasBoxShadow: boolean
  boxShadow: string
  opacity: number
  width: number
  height: number
  borderColors: readonly [string, string, string, string]
  backgroundColor: string
}

export type ThemeParitySnapshot = {
  elements: Map<Element, ElementThemeSnapshot>
  neutralBorderTokens: OklchColor[]
  neutralBgTokens: OklchColor[]
}

const PORTAL_SELECTORS = [
  "[data-base-ui-portal]",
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
  '[data-slot="select-content"]',
].join(", ")

const SKIPPED_HTML_TAGS = new Set(["SCRIPT", "STYLE", "LINK", "META", "NOSCRIPT", "HEAD", "TITLE", "BR", "WBR"])
const SKIPPED_SVG_TAGS = new Set([
  "PATH",
  "CIRCLE",
  "ELLIPSE",
  "RECT",
  "LINE",
  "POLYLINE",
  "POLYGON",
  "DEFS",
  "LINEARGRADIENT",
  "RADIALGRADIENT",
  "STOP",
  "CLIPPATH",
  "MASK",
  "FILTER",
  "FETURBULENCE",
  "FECOLORMATRIX",
  "USE",
  "SYMBOL",
  "TITLE",
  "DESC",
])

const BORDER_WIDTH_TOLERANCE_PX = 0.1
const BORDER_RADIUS_TOLERANCE_PX = 0.5
const PADDING_TOLERANCE_PX = 0.5
const FONT_METRIC_TOLERANCE_PX = 0.2
const OPACITY_TOLERANCE = 0.02
const LAYOUT_SIZE_TOLERANCE_PX = 1.0

const CHROMATIC_MIN_ALPHA = 0.15
const CHROMATIC_MIN_CHROMA = 0.045
const NEUTRAL_MAX_ALPHA = 0.05
const NEUTRAL_MAX_CHROMA = 0.028

const PARITY_TRANSITION_FREEZE_ATTR = "data-alook-theme-parity-freeze"

export function installThemeParityTransitionFreeze(): () => void {
  const style = document.createElement("style")
  style.setAttribute(PARITY_TRANSITION_FREEZE_ATTR, "true")
  style.textContent = "*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; }"
  document.head.appendChild(style)
  return () => {
    style.remove()
  }
}

function srgbChannelToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

function srgbToOklch(r: number, g: number, b: number, alpha: number): OklchColor {
  const lr = srgbChannelToLinear(Math.max(0, Math.min(1, r)))
  const lg = srgbChannelToLinear(Math.max(0, Math.min(1, g)))
  const lb = srgbChannelToLinear(Math.max(0, Math.min(1, b)))

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)

  const okL = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
  const okA = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
  const okB = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
  const okC = Math.hypot(okA, okB)
  const okH = ((Math.atan2(okB, okA) * 180) / Math.PI + 360) % 360

  return { l: okL, c: okC, h: okH, alpha }
}

function parseAlphaToken(raw: string | undefined): number {
  if (!raw) return 1
  const trimmed = raw.trim()
  if (trimmed === "none") return 0
  if (trimmed.endsWith("%")) {
    const parsed = Number.parseFloat(trimmed.slice(0, -1))
    return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed / 100)) : 1
  }
  const parsed = Number.parseFloat(trimmed)
  return Number.isFinite(parsed) ? Math.max(0, Math.min(1, parsed)) : 1
}

function parseUnitNumber(raw: string, percentScale = 1): number {
  const trimmed = raw.trim()
  if (trimmed === "none") return 0
  if (trimmed.endsWith("%")) {
    const parsed = Number.parseFloat(trimmed.slice(0, -1))
    return Number.isFinite(parsed) ? (parsed / 100) * percentScale : 0
  }
  const parsed = Number.parseFloat(trimmed)
  return Number.isFinite(parsed) ? parsed : 0
}

function parseAngleDegrees(raw: string): number {
  const trimmed = raw.trim()
  if (trimmed === "none") return 0
  if (trimmed.endsWith("deg")) return Number.parseFloat(trimmed.slice(0, -3)) || 0
  if (trimmed.endsWith("rad")) return ((Number.parseFloat(trimmed.slice(0, -3)) || 0) * 180) / Math.PI
  if (trimmed.endsWith("turn")) return (Number.parseFloat(trimmed.slice(0, -4)) || 0) * 360
  if (trimmed.endsWith("grad")) return (Number.parseFloat(trimmed.slice(0, -4)) || 0) * 0.9
  return Number.parseFloat(trimmed) || 0
}

export function parseCssColorToOklch(raw: string): OklchColor | null {
  const value = raw.trim().toLowerCase()
  if (!value || value === "transparent") {
    return { l: 0, c: 0, h: 0, alpha: 0 }
  }

  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/.exec(value)
  if (rgbMatch) {
    const body = rgbMatch[1]!.trim()
    const [channelsPart, alphaPart] = body.split("/")
    const parts = channelsPart!.trim().split(/[\s,]+/).filter(Boolean)
    if (parts.length < 3) return null
    const r = parts[0]!.endsWith("%") ? parseUnitNumber(parts[0]!, 1) : parseUnitNumber(parts[0]!) / 255
    const g = parts[1]!.endsWith("%") ? parseUnitNumber(parts[1]!, 1) : parseUnitNumber(parts[1]!) / 255
    const b = parts[2]!.endsWith("%") ? parseUnitNumber(parts[2]!, 1) : parseUnitNumber(parts[2]!) / 255
    const alpha = alphaPart !== undefined ? parseAlphaToken(alphaPart) : parseAlphaToken(parts[3])
    return srgbToOklch(r, g, b, alpha)
  }

  const srgbMatch = /^color\(\s*srgb\s+([^)]+)\s*\)$/.exec(value)
  if (srgbMatch) {
    const [channelsPart, alphaPart] = srgbMatch[1]!.split("/")
    const parts = channelsPart!.trim().split(/\s+/).filter(Boolean)
    if (parts.length < 3) return null
    return srgbToOklch(
      parseUnitNumber(parts[0]!, 1),
      parseUnitNumber(parts[1]!, 1),
      parseUnitNumber(parts[2]!, 1),
      parseAlphaToken(alphaPart),
    )
  }

  const oklchMatch = /^oklch\(\s*([^)]+)\s*\)$/.exec(value)
  if (oklchMatch) {
    const [channelsPart, alphaPart] = oklchMatch[1]!.split("/")
    const parts = channelsPart!.trim().split(/\s+/).filter(Boolean)
    if (parts.length < 3) return null
    const l = parseUnitNumber(parts[0]!, 1)
    const c = parseUnitNumber(parts[1]!, 0.4)
    const h = ((parseAngleDegrees(parts[2]!) % 360) + 360) % 360
    return { l, c, h, alpha: parseAlphaToken(alphaPart) }
  }

  const oklabMatch = /^oklab\(\s*([^)]+)\s*\)$/.exec(value)
  if (oklabMatch) {
    const [channelsPart, alphaPart] = oklabMatch[1]!.split("/")
    const parts = channelsPart!.trim().split(/\s+/).filter(Boolean)
    if (parts.length < 3) return null
    const l = parseUnitNumber(parts[0]!, 1)
    const a = parseUnitNumber(parts[1]!, 0.4)
    const b = parseUnitNumber(parts[2]!, 0.4)
    const c = Math.hypot(a, b)
    const h = ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360
    return { l, c, h, alpha: parseAlphaToken(alphaPart) }
  }

  return null
}

function isChromaticOklch(color: OklchColor | null): boolean {
  return color !== null && color.alpha >= CHROMATIC_MIN_ALPHA && color.c >= CHROMATIC_MIN_CHROMA
}

function isNeutralOklch(color: OklchColor | null, neutralTokens: readonly OklchColor[]): boolean {
  if (!color) return false
  if (color.alpha < NEUTRAL_MAX_ALPHA || color.c < NEUTRAL_MAX_CHROMA) return true
  for (const token of neutralTokens) {
    if (
      Math.abs(color.l - token.l) <= 0.04 &&
      Math.abs(color.c - token.c) <= 0.015 &&
      Math.abs(color.alpha - token.alpha) <= 0.05
    ) {
      return true
    }
  }
  return false
}

function resolveSurfaceTokens(surface: HTMLElement, tokenNames: readonly string[]): OklchColor[] {
  const probe = document.createElement("span")
  probe.setAttribute("data-alook-parity-probe", "true")
  probe.style.cssText = "display:none!important;pointer-events:none!important;"
  surface.appendChild(probe)
  const resolved: OklchColor[] = []
  try {
    for (const token of tokenNames) {
      probe.style.color = `var(${token})`
      const computed = window.getComputedStyle(probe).color
      const parsed = parseCssColorToOklch(computed)
      if (parsed) resolved.push(parsed)
    }
  } finally {
    probe.remove()
  }
  return resolved
}

function describeElement(el: Element): string {
  const tag = el.tagName.toLowerCase()
  const testId = el.getAttribute("data-testid")
  if (testId) return `${tag}[data-testid="${testId}"]`
  const slot = el.getAttribute("data-slot")
  const variant = el.getAttribute("data-variant")
  if (slot && variant) return `${tag}[data-slot="${slot}"][data-variant="${variant}"]`
  if (slot) return `${tag}[data-slot="${slot}"]`
  if (variant) return `${tag}[data-variant="${variant}"]`
  const role = el.getAttribute("role")
  if (role) return `${tag}[role="${role}"]`
  const cls = typeof el.className === "string"
    ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 2).join(".")
    : ""
  return cls ? `${tag}.${cls}` : tag
}

function hasEffectiveBoxShadow(raw: string): boolean {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed || trimmed === "none") return false
  const stripped = trimmed.replace(/\s+/g, " ")
  if (stripped === "rgba(0, 0, 0, 0) 0px 0px 0px 0px" || stripped === "rgb(0, 0, 0) 0px 0px 0px 0px") {
    return false
  }
  return true
}

function hasOwnRunningAnimation(node: Element, subtree = false): boolean {
  if (typeof node.getAnimations !== "function") return false
  try {
    const anims = subtree ? node.getAnimations({ subtree: true }) : node.getAnimations()
    return anims.some((anim) => anim.playState === "running")
  } catch {
    if (!subtree) return false
    try {
      return node.getAnimations().some((anim) => anim.playState === "running")
    } catch {
      return false
    }
  }
}

function collectRunningAnimationSets(root: HTMLElement): {
  targets: Set<Element>
  svgWithAnimatedDescendant: Set<Element>
} | null {
  if (typeof document === "undefined" || typeof document.getAnimations !== "function") {
    return null
  }
  const targets = new Set<Element>()
  const svgWithAnimatedDescendant = new Set<Element>()
  try {
    for (const anim of document.getAnimations()) {
      if (anim.playState !== "running") continue
      const target = (anim.effect as KeyframeEffect | null)?.target
      if (!(target instanceof Element)) continue
      targets.add(target)
      for (let cur: Element | null = target.parentElement; cur; cur = cur.parentElement) {
        if (cur instanceof SVGElement) svgWithAnimatedDescendant.add(cur)
        if (cur === root || cur === document.body || cur === document.documentElement) break
      }
    }
  } catch {
    return null
  }
  return { targets, svgWithAnimatedDescendant }
}

function hasElementRunningAnimation(
  el: Element,
  root: HTMLElement | undefined,
  ownCache: Map<Element, boolean>,
  ancestorCache: Map<Element, boolean>,
  docAnims: { targets: Set<Element>; svgWithAnimatedDescendant: Set<Element> } | null,
): boolean {
  if (el.closest('[data-slot="number-ticker"], number-flow-react')) return true
  const checkOwn = (node: Element): boolean => {
    const cached = ownCache.get(node)
    if (cached !== undefined) return cached
    const hasMockedGetter = Object.prototype.hasOwnProperty.call(node, "getAnimations")
    const running = docAnims && !hasMockedGetter
      ? docAnims.targets.has(node)
      : hasOwnRunningAnimation(node)
    ownCache.set(node, running)
    return running
  }
  const hasAncestorAnim = (node: Element): boolean => {
    const cached = ancestorCache.get(node)
    if (cached !== undefined) return cached
    const chain: Element[] = []
    let found = false
    for (let cur: Element | null = node; cur; cur = cur.parentElement) {
      const hit = ancestorCache.get(cur)
      if (hit !== undefined) {
        found = hit
        break
      }
      chain.push(cur)
      if (checkOwn(cur)) {
        found = true
        break
      }
      if (cur === root || cur === document.body || cur === document.documentElement) break
    }
    for (const item of chain) ancestorCache.set(item, found)
    return found
  }
  if (hasAncestorAnim(el)) return true
  if (el instanceof SVGElement) {
    if (docAnims && !Object.prototype.hasOwnProperty.call(el, "getAnimations")) {
      if (docAnims.svgWithAnimatedDescendant.has(el)) return true
    } else {
      if (hasOwnRunningAnimation(el, true)) return true
      for (const desc of el.querySelectorAll("*")) {
        if (checkOwn(desc)) return true
      }
    }
  }
  return false
}

function isAllowedDarkNeonGlow(el: Element): boolean {
  // INT-4: Technostalgia active reaction chip intentionally adds a dark neon glow
  // (technostalgia-community.css:1025-1029).
  const testId = el.getAttribute("data-testid")
  if (testId && testId.startsWith("community-reaction-chip-") && el.getAttribute("aria-pressed") === "true") {
    return Boolean(el.closest(".alook-tn"))
  }
  return false
}

function isLiveTimeDrivenElement(el: Element): boolean {
  // INT-6: Continuous ticking or async demo surfaces whose dimensions/opacity
  // evolve over wall-clock time independently of Light/Dark theme state.
  if (el.closest('[data-slot="number-ticker"], number-flow-react')) return true
  if (el.closest('[role="status"] > span[aria-hidden="true"][style*="1080px"]')) return true
  if (el.classList.contains("ot-pct") || el.closest(".ot-pct")) return true
  if (el.closest("[data-share-card-width]")) return true
  if (el.closest('[data-testid="landing-hero-papers"], [data-testid="landing-closing-avatars"]')) return true
  return false
}

function collectVisibleCandidateStyles(root: HTMLElement): Array<{
  el: Element
  style: CSSStyleDeclaration
  isSvgGroup: boolean
  opacity: number
}> {
  const collected: Array<{
    el: Element
    style: CSSStyleDeclaration
    isSvgGroup: boolean
    opacity: number
  }> = []
  const seen = new Set<Element>()
  const visitSubtree = (container: Element) => {
    const visitNode = (el: Element): boolean => {
      if (seen.has(el) || !el.isConnected) return false
      if (el.hasAttribute("data-alook-parity-probe") || el.hasAttribute(PARITY_TRANSITION_FREEZE_ATTR)) {
        return false
      }
      const isSvg = el instanceof SVGElement
      const tag = el.tagName.toUpperCase()
      const style = window.getComputedStyle(el)
      if (style.display === "none") return false
      const opacity = Number.parseFloat(style.opacity) || 0
      const isSvgGroup = isSvg && tag === "G"
      if (!isSvgGroup && opacity === 0) return false
      seen.add(el)
      if (style.visibility !== "hidden") {
        const shouldRecord = isSvg
          ? tag === "G" || tag === "SVG" || !SKIPPED_SVG_TAGS.has(tag)
          : !SKIPPED_HTML_TAGS.has(el.tagName)
        if (shouldRecord) {
          collected.push({ el, style, isSvgGroup, opacity })
        }
      }
      return true
    }

    if (!visitNode(container)) return
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        return visitNode(node as Element) ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_REJECT
      },
    })
    walker.nextNode()
  }

  visitSubtree(root)
  for (const portal of document.body.querySelectorAll(PORTAL_SELECTORS)) {
    if (!root.contains(portal)) {
      visitSubtree(portal)
    }
  }
  return collected
}

function isElementVisibleForParity(el: Element, style: CSSStyleDeclaration): boolean {
  if (!el.isConnected) return false
  if (style.display === "none" || style.visibility === "hidden") return false
  if (el instanceof SVGElement && el.tagName.toUpperCase() === "G") {
    const rect = el.getBoundingClientRect()
    return rect.width > 0.5 || rect.height > 0.5
  }
  if (Number.parseFloat(style.opacity) === 0) return false
  const rect = el.getBoundingClientRect()
  return rect.width > 0.5 && rect.height > 0.5
}

export function captureThemeParitySnapshot(
  root: HTMLElement,
  surface: HTMLElement = root.querySelector<HTMLElement>("[data-storybook-product-surface]") ?? document.documentElement,
): ThemeParitySnapshot {
  const candidates = collectVisibleCandidateStyles(root)
  const elements = new Map<Element, ElementThemeSnapshot>()
  const ownAnimCache = new Map<Element, boolean>()
  const ancestorAnimCache = new Map<Element, boolean>()
  const docAnims = collectRunningAnimationSets(root)

  for (const { el, style, isSvgGroup, opacity } of candidates) {
    const rect = el.getBoundingClientRect()
    const visible = isSvgGroup
      ? rect.width > 0.5 || rect.height > 0.5
      : rect.width > 0.5 && rect.height > 0.5
    if (!visible) continue
    const slot = el.getAttribute("data-slot")
    const isScrollbarPart =
      slot === "scroll-area-scrollbar" ||
      slot === "scroll-area-thumb" ||
      Boolean(el.closest('[data-slot="scroll-area-scrollbar"]'))

    elements.set(el, {
      selector: describeElement(el),
      visible: true,
      isSvgGroup,
      hasRunningAnimation:
        isLiveTimeDrivenElement(el)
        || hasElementRunningAnimation(el, root, ownAnimCache, ancestorAnimCache, docAnims),
      isScrollbarPart,
      allowDarkNeonGlow: isAllowedDarkNeonGlow(el),
      borderWidths: [
        Number.parseFloat(style.borderTopWidth) || 0,
        Number.parseFloat(style.borderRightWidth) || 0,
        Number.parseFloat(style.borderBottomWidth) || 0,
        Number.parseFloat(style.borderLeftWidth) || 0,
      ],
      borderRadii: [
        Number.parseFloat(style.borderTopLeftRadius) || 0,
        Number.parseFloat(style.borderTopRightRadius) || 0,
        Number.parseFloat(style.borderBottomRightRadius) || 0,
        Number.parseFloat(style.borderBottomLeftRadius) || 0,
      ],
      paddings: [
        Number.parseFloat(style.paddingTop) || 0,
        Number.parseFloat(style.paddingRight) || 0,
        Number.parseFloat(style.paddingBottom) || 0,
        Number.parseFloat(style.paddingLeft) || 0,
      ],
      fontSize: Number.parseFloat(style.fontSize) || 0,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
      hasBoxShadow: hasEffectiveBoxShadow(style.boxShadow),
      boxShadow: style.boxShadow,
      opacity,
      width: rect.width,
      height: rect.height,
      borderColors: [
        style.borderTopColor,
        style.borderRightColor,
        style.borderBottomColor,
        style.borderLeftColor,
      ],
      backgroundColor: style.backgroundColor,
    })
  }

  return {
    elements,
    neutralBorderTokens: resolveSurfaceTokens(surface, ["--border", "--input", "--muted", "--secondary"]),
    neutralBgTokens: resolveSurfaceTokens(surface, [
      "--muted",
      "--input",
      "--secondary",
      "--background",
      "--card",
      "--popover",
    ]),
  }
}

const SIDE_NAMES = ["top", "right", "bottom", "left"] as const
const CORNER_NAMES = ["top-left", "top-right", "bottom-right", "bottom-left"] as const

export function compareThemeParitySnapshots(
  light: ThemeParitySnapshot,
  dark: ThemeParitySnapshot,
  lightAfterRestore?: ThemeParitySnapshot,
): ThemeParityViolation[] {
  const violations: ThemeParityViolation[] = []

  const isReversibleMetric = (
    lightBefore: number,
    darkValue: number,
    lightAfter: number | undefined,
    tolerance: number,
  ): boolean => {
    if (lightAfter === undefined) return true
    return (
      Math.abs(lightAfter - lightBefore) <= tolerance &&
      Math.abs(darkValue - lightAfter) > tolerance
    )
  }

  for (const [el, lightSnap] of light.elements.entries()) {
    const darkSnap = dark.elements.get(el)
    if (!darkSnap) continue
    // INT-1: artwork/screenshot swaps intentionally hide one element per mode.
    if (!lightSnap.visible || !darkSnap.visible) continue
    const restoreSnap = lightAfterRestore?.elements.get(el)

    if (lightSnap.isSvgGroup) {
      if (
        !lightSnap.hasRunningAnimation &&
        !darkSnap.hasRunningAnimation &&
        Math.abs(lightSnap.opacity - darkSnap.opacity) > OPACITY_TOLERANCE &&
        isReversibleMetric(lightSnap.opacity, darkSnap.opacity, restoreSnap?.opacity, OPACITY_TOLERANCE)
      ) {
        violations.push({
          kind: "opacity",
          property: "opacity",
          selector: lightSnap.selector,
          lightValue: String(lightSnap.opacity),
          darkValue: String(darkSnap.opacity),
          detail: `SVG group opacity changed from ${lightSnap.opacity} to ${darkSnap.opacity} in dark mode`,
        })
      }
      continue
    }

    for (let side = 0; side < 4; side += 1) {
      const lw = lightSnap.borderWidths[side]!
      const dw = darkSnap.borderWidths[side]!
      if (Math.abs(lw - dw) > BORDER_WIDTH_TOLERANCE_PX) {
        violations.push({
          kind: "border-width",
          property: `border-${SIDE_NAMES[side]}-width`,
          selector: lightSnap.selector,
          lightValue: `${lw}px`,
          darkValue: `${dw}px`,
          detail: `border-${SIDE_NAMES[side]}-width changed from ${lw}px to ${dw}px in dark mode`,
        })
      }
    }

    for (let corner = 0; corner < 4; corner += 1) {
      const lr = lightSnap.borderRadii[corner]!
      const dr = darkSnap.borderRadii[corner]!
      if (Math.abs(lr - dr) > BORDER_RADIUS_TOLERANCE_PX) {
        violations.push({
          kind: "border-radius",
          property: `border-${CORNER_NAMES[corner]}-radius`,
          selector: lightSnap.selector,
          lightValue: `${lr}px`,
          darkValue: `${dr}px`,
          detail: `border-${CORNER_NAMES[corner]}-radius changed from ${lr}px to ${dr}px in dark mode`,
        })
      }
    }

    for (let side = 0; side < 4; side += 1) {
      const lp = lightSnap.paddings[side]!
      const dp = darkSnap.paddings[side]!
      if (Math.abs(lp - dp) > PADDING_TOLERANCE_PX) {
        violations.push({
          kind: "padding",
          property: `padding-${SIDE_NAMES[side]}`,
          selector: lightSnap.selector,
          lightValue: `${lp}px`,
          darkValue: `${dp}px`,
          detail: `padding-${SIDE_NAMES[side]} changed from ${lp}px to ${dp}px in dark mode`,
        })
      }
    }

    if (Math.abs(lightSnap.fontSize - darkSnap.fontSize) > FONT_METRIC_TOLERANCE_PX) {
      violations.push({
        kind: "typography",
        property: "font-size",
        selector: lightSnap.selector,
        lightValue: `${lightSnap.fontSize}px`,
        darkValue: `${darkSnap.fontSize}px`,
        detail: `font-size changed from ${lightSnap.fontSize}px to ${darkSnap.fontSize}px in dark mode`,
      })
    }

    if (lightSnap.fontWeight !== darkSnap.fontWeight) {
      violations.push({
        kind: "typography",
        property: "font-weight",
        selector: lightSnap.selector,
        lightValue: lightSnap.fontWeight,
        darkValue: darkSnap.fontWeight,
        detail: `font-weight changed from ${lightSnap.fontWeight} to ${darkSnap.fontWeight} in dark mode`,
      })
    }

    const lightLh = Number.parseFloat(lightSnap.lineHeight)
    const darkLh = Number.parseFloat(darkSnap.lineHeight)
    if (Number.isFinite(lightLh) && Number.isFinite(darkLh)) {
      if (Math.abs(lightLh - darkLh) > FONT_METRIC_TOLERANCE_PX) {
        violations.push({
          kind: "typography",
          property: "line-height",
          selector: lightSnap.selector,
          lightValue: `${lightLh}px`,
          darkValue: `${darkLh}px`,
          detail: `line-height changed from ${lightLh}px to ${darkLh}px in dark mode`,
        })
      }
    } else if (lightSnap.lineHeight !== darkSnap.lineHeight) {
      violations.push({
        kind: "typography",
        property: "line-height",
        selector: lightSnap.selector,
        lightValue: lightSnap.lineHeight,
        darkValue: darkSnap.lineHeight,
        detail: `line-height changed from ${lightSnap.lineHeight} to ${darkSnap.lineHeight} in dark mode`,
      })
    }

    if (lightSnap.hasBoxShadow !== darkSnap.hasBoxShadow) {
      const allowedGlow = !lightSnap.hasBoxShadow && darkSnap.hasBoxShadow && lightSnap.allowDarkNeonGlow
      if (!allowedGlow) {
        violations.push({
          kind: "box-shadow-presence",
          property: "box-shadow",
          selector: lightSnap.selector,
          lightValue: lightSnap.hasBoxShadow ? lightSnap.boxShadow : "none",
          darkValue: darkSnap.hasBoxShadow ? darkSnap.boxShadow : "none",
          detail: `box-shadow presence flipped (${lightSnap.hasBoxShadow ? "present" : "none"} -> ${darkSnap.hasBoxShadow ? "present" : "none"}) in dark mode`,
        })
      }
    }

    if (
      !lightSnap.hasRunningAnimation &&
      !darkSnap.hasRunningAnimation &&
      !lightSnap.isScrollbarPart &&
      Math.abs(lightSnap.opacity - darkSnap.opacity) > OPACITY_TOLERANCE &&
      isReversibleMetric(lightSnap.opacity, darkSnap.opacity, restoreSnap?.opacity, OPACITY_TOLERANCE)
    ) {
      violations.push({
        kind: "opacity",
        property: "opacity",
        selector: lightSnap.selector,
        lightValue: String(lightSnap.opacity),
        darkValue: String(darkSnap.opacity),
        detail: `opacity changed from ${lightSnap.opacity} to ${darkSnap.opacity} in dark mode`,
      })
    }

    if (!lightSnap.hasRunningAnimation && !darkSnap.hasRunningAnimation && !lightSnap.isScrollbarPart) {
      if (
        Math.abs(lightSnap.width - darkSnap.width) > LAYOUT_SIZE_TOLERANCE_PX &&
        isReversibleMetric(lightSnap.width, darkSnap.width, restoreSnap?.width, LAYOUT_SIZE_TOLERANCE_PX)
      ) {
        violations.push({
          kind: "layout-size",
          property: "width",
          selector: lightSnap.selector,
          lightValue: `${Math.round(lightSnap.width * 100) / 100}px`,
          darkValue: `${Math.round(darkSnap.width * 100) / 100}px`,
          detail: `width shifted from ${Math.round(lightSnap.width * 100) / 100}px to ${Math.round(darkSnap.width * 100) / 100}px in dark mode`,
        })
      }
      if (
        Math.abs(lightSnap.height - darkSnap.height) > LAYOUT_SIZE_TOLERANCE_PX &&
        isReversibleMetric(lightSnap.height, darkSnap.height, restoreSnap?.height, LAYOUT_SIZE_TOLERANCE_PX)
      ) {
        violations.push({
          kind: "layout-size",
          property: "height",
          selector: lightSnap.selector,
          lightValue: `${Math.round(lightSnap.height * 100) / 100}px`,
          darkValue: `${Math.round(darkSnap.height * 100) / 100}px`,
          detail: `height shifted from ${Math.round(lightSnap.height * 100) / 100}px to ${Math.round(darkSnap.height * 100) / 100}px in dark mode`,
        })
      }
    }

    for (let side = 0; side < 4; side += 1) {
      if (lightSnap.borderWidths[side]! <= BORDER_WIDTH_TOLERANCE_PX) continue
      if (darkSnap.borderWidths[side]! <= BORDER_WIDTH_TOLERANCE_PX) continue
      const lightColor = parseCssColorToOklch(lightSnap.borderColors[side]!)
      const darkColor = parseCssColorToOklch(darkSnap.borderColors[side]!)
      if (isChromaticOklch(lightColor) && isNeutralOklch(darkColor, dark.neutralBorderTokens)) {
        violations.push({
          kind: "semantic-border-collapse",
          property: `border-${SIDE_NAMES[side]}-color`,
          selector: lightSnap.selector,
          lightValue: lightSnap.borderColors[side]!,
          darkValue: darkSnap.borderColors[side]!,
          detail: `chromatic light border-${SIDE_NAMES[side]}-color collapsed to neutral in dark mode`,
        })
        break
      }
    }

    const lightBg = parseCssColorToOklch(lightSnap.backgroundColor)
    const darkBg = parseCssColorToOklch(darkSnap.backgroundColor)
    if (isChromaticOklch(lightBg) && isNeutralOklch(darkBg, dark.neutralBgTokens)) {
      violations.push({
        kind: "semantic-bg-collapse",
        property: "background-color",
        selector: lightSnap.selector,
        lightValue: lightSnap.backgroundColor,
        darkValue: darkSnap.backgroundColor,
        detail: "chromatic light background-color collapsed to neutral in dark mode",
      })
    }
  }

  return violations
}

const HTML_PREVIEW_MAX_EXPANDED_HEIGHT_PX = 2000
const HTML_PREVIEW_LAZY_MARGIN_PX = 600
const HTML_PREVIEW_STABLE_FRAMES = 3
const HTML_PREVIEW_ACTIONS_OPT_OUT = [
  "[data-share-card]",
  "[data-share-card-source]",
  "[data-share-card-width]",
  '[data-slot="dialog-description"]',
  '[data-message-block-actions="disabled"]',
].join(", ")
const HTML_PREVIEW_ACTIONS_ENABLED = [
  '[data-message-block-actions="enabled"]',
  "[data-message-rows] [data-msg-id]",
  "[data-thread-opener]",
].join(", ")
const nextFrame = () => new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()) })

function htmlPreviewExpectsActions(preview: HTMLElement): boolean {
  const enabled = preview.closest(HTML_PREVIEW_ACTIONS_ENABLED)
  if (!enabled) return false
  const optOut = preview.closest(HTML_PREVIEW_ACTIONS_OPT_OUT)
  return !optOut || (optOut !== enabled && optOut.contains(enabled))
}

function isPreviewNearViewport(preview: HTMLElement): boolean {
  const rect = preview.getBoundingClientRect()
  const scroller = preview.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')
    ?? preview.closest("[data-message-list-content]")?.parentElement
    ?? null
  const bounds = scroller ? scroller.getBoundingClientRect() : { top: 0, bottom: window.innerHeight }
  return rect.bottom >= bounds.top - HTML_PREVIEW_LAZY_MARGIN_PX
    && rect.top <= bounds.bottom + HTML_PREVIEW_LAZY_MARGIN_PX
}

function previewViolation(
  preview: Element,
  property: string,
  lightValue: string,
  darkValue: string,
  detail: string,
): ThemeParityViolation {
  return { kind: "html-preview-readiness", property, selector: describeElement(preview), lightValue, darkValue, detail }
}

export type SettledHtmlPreviews = {
  tracked: Set<HTMLElement>
  overlays: Map<HTMLElement, Element | null>
  violations: ThemeParityViolation[]
}

export async function settleHtmlPreviewsForParity(
  root: HTMLElement,
  stage: "light" | "dark",
  timeoutMs: number,
  previouslyTracked?: ReadonlySet<HTMLElement>,
): Promise<SettledHtmlPreviews> {
  const tracked = new Set<HTMLElement>(previouslyTracked)
  for (const preview of root.querySelectorAll<HTMLElement>("[data-html-preview]")) {
    if (!isElementVisibleForParity(preview, window.getComputedStyle(preview))) continue
    const status = preview.getAttribute("data-html-preview-status")
    if (!preview.querySelector("iframe") && status !== "error" && !isPreviewNearViewport(preview)) continue
    tracked.add(preview)
  }
  const overlays = new Map<HTMLElement, Element | null>()
  const violations: ThemeParityViolation[] = []
  if (tracked.size === 0) return { tracked, overlays, violations }

  const stability = new Map<HTMLElement, { sig: string; overlay: Element | null; count: number }>()
  const pending = new Map<HTMLElement, string>()
  const deadline = performance.now() + Math.max(0, timeoutMs)

  while (true) {
    pending.clear()
    let hasError = false
    for (const preview of tracked) {
      if (!preview.isConnected || !isElementVisibleForParity(preview, window.getComputedStyle(preview))) {
        stability.delete(preview); pending.set(preview, "preview disconnected or hidden"); continue
      }
      const status = preview.getAttribute("data-html-preview-status")
      if (status === "error") {
        stability.delete(preview); pending.set(preview, "status=error"); hasError = true; continue
      }
      if (status !== "ready") {
        stability.delete(preview); pending.set(preview, `status=${status ?? "missing"}`); continue
      }
      const iframe = preview.querySelector<HTMLIFrameElement>("iframe")
      if (!iframe || !iframe.isConnected) {
        stability.delete(preview); pending.set(preview, "iframe not mounted"); continue
      }
      const iframeStyle = window.getComputedStyle(iframe)
      const iframeHeight = iframe.getBoundingClientRect().height
      if (!isElementVisibleForParity(iframe, iframeStyle) || (Number.parseFloat(iframeStyle.opacity) || 0) < 0.99) {
        stability.delete(preview); pending.set(preview, "iframe not revealed"); continue
      }
      const hasTrack = preview.querySelector('[data-slot="html-preview-scrollbar"]') !== null
      if (preview.hasAttribute("data-expanded") && iframeHeight < HTML_PREVIEW_MAX_EXPANDED_HEIGHT_PX - 1 && hasTrack) {
        stability.delete(preview)
        pending.set(preview, `scrollbar track present at expanded height ${Math.round(iframeHeight)}px`)
        continue
      }
      const expectsActions = htmlPreviewExpectsActions(preview)
      const overlay = preview.querySelector('[data-slot="message-block-action-bar-overlay"]')
      if (expectsActions) {
        if (!overlay || !overlay.isConnected) {
          stability.delete(preview); pending.set(preview, "expected action-bar overlay missing"); continue
        }
        if (!isElementVisibleForParity(overlay, window.getComputedStyle(overlay))) {
          stability.delete(preview); pending.set(preview, "expected action-bar overlay hidden"); continue
        }
      }
      const sig = `${Math.round(iframeHeight)}:${hasTrack ? 1 : 0}:${overlay ? window.getComputedStyle(overlay).paddingRight : "none"}`
      const prev = stability.get(preview)
      const count = prev && prev.sig === sig && prev.overlay === overlay ? prev.count + 1 : 1
      stability.set(preview, { sig, overlay, count })
      if (count < HTML_PREVIEW_STABLE_FRAMES) pending.set(preview, `stabilizing (${count}/${HTML_PREVIEW_STABLE_FRAMES})`)
    }
    if (pending.size === 0 || hasError || performance.now() >= deadline) break
    await nextFrame()
  }

  for (const preview of tracked) {
    const reason = pending.get(preview)
    if (reason) {
      violations.push(
        previewViolation(
          preview,
          "readiness",
          stage === "light" ? reason : "settled",
          stage === "dark" ? reason : "not-checked",
          `HTML preview failed to settle before ${stage} capture (${reason})`,
        ),
      )
    } else {
      overlays.set(preview, stability.get(preview)?.overlay ?? null)
    }
  }
  return { tracked, overlays, violations }
}

export function checkHtmlPreviewOverlayContinuity(
  light: SettledHtmlPreviews,
  dark: SettledHtmlPreviews,
  lightSnap: ThemeParitySnapshot,
  darkSnap: ThemeParitySnapshot,
): ThemeParityViolation[] {
  const violations: ThemeParityViolation[] = []
  for (const [preview, lightOverlay] of light.overlays.entries()) {
    const expectsActions = htmlPreviewExpectsActions(preview)
    const darkOverlay = dark.overlays.get(preview) ?? null
    if (lightOverlay !== darkOverlay) {
      const detail = darkOverlay === null
        ? "HTML preview action-bar overlay disappeared between light and dark captures"
        : lightOverlay === null
          ? "HTML preview action-bar overlay appeared between light and dark captures"
          : "HTML preview action-bar overlay element was replaced between light and dark captures"
      violations.push(previewViolation(preview, "overlay", lightOverlay ? "present" : "missing", darkOverlay ? "present" : "missing", detail))
      continue
    }
    if (expectsActions && lightOverlay === null) {
      violations.push(previewViolation(preview, "overlay", "missing", "missing", "Expected HTML preview action-bar overlay missing in both light and dark captures"))
      continue
    }
    if (lightOverlay !== null) {
      const lv = lightSnap.elements.get(lightOverlay)?.visible === true
      const dv = darkSnap.elements.get(lightOverlay)?.visible === true
      if (expectsActions && (!lv || !dv)) {
        violations.push(previewViolation(preview, "overlay", lv ? "visible" : "hidden", dv ? "visible" : "hidden", "Expected HTML preview action-bar overlay must be visible in both light and dark captures"))
      } else if (lv !== dv) {
        violations.push(previewViolation(preview, "overlay", lv ? "visible" : "hidden", dv ? "visible" : "hidden", "HTML preview action-bar overlay visibility changed between light and dark captures"))
      }
    }
  }
  for (const [preview, darkOverlay] of dark.overlays.entries()) {
    if (!light.overlays.has(preview) && darkOverlay !== null) {
      violations.push(previewViolation(preview, "overlay", "missing", "present", "HTML preview appeared between light and dark captures"))
    }
  }
  return violations
}
