import { isElementVisible } from "./rounded-corner-clip-audit"

export type LayoutParityViolationKind = "group-responsive-parity" | "tabs-count-baseline"

export type LayoutParityViolation = {
  stage: string
  kind: LayoutParityViolationKind
  selector: string
  detail: string
}

const NUMERIC_COUNT_RE = /^\d+\+?$/
const INTERACTIVE_CONTROL_SELECTOR =
  '[data-slot="tabs-list"], [role="switch"], input, select, textarea, button'
const PORTALED_OVERLAY_SELECTOR =
  '[data-slot="popover-content"], [data-slot="dialog-content"], [data-slot="sheet-content"]'

function describeElement(el: HTMLElement): string {
  const testId = el.getAttribute("data-testid")
  if (testId) return `${el.tagName.toLowerCase()}[data-testid="${testId}"]`
  const slot = el.getAttribute("data-slot")
  if (slot) return `${el.tagName.toLowerCase()}[data-slot="${slot}"]`
  if (el.id) return `${el.tagName.toLowerCase()}#${el.id}`
  return el.tagName.toLowerCase()
}

function collectAuditRoots(root: ParentNode): ParentNode[] {
  const roots: ParentNode[] = [root]
  if (typeof document === "undefined") return roots
  for (const portal of document.body.querySelectorAll<HTMLElement>(PORTALED_OVERLAY_SELECTOR)) {
    if (!isElementVisible(portal)) continue
    if (root instanceof Node && root.contains(portal)) continue
    roots.push(portal)
  }
  return roots
}

function parsePx(value: string): number {
  const n = Number.parseFloat(value)
  return Number.isFinite(n) ? n : 0
}

function hasVisibleBackground(bg: string): boolean {
  if (!bg || bg === "transparent") return false
  const rgba = bg.match(/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)$/)
  if (rgba) return Number.parseFloat(rgba[1]!) > 0.01
  return true
}

function measureTextBottom(el: HTMLElement): number | null {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  let node: Node | null = walker.nextNode()
  let bottom: number | null = null
  while (node) {
    if ((node.textContent ?? "").trim().length > 0) {
      const range = document.createRange()
      range.selectNodeContents(node)
      const rect = range.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) {
        bottom = bottom === null ? rect.bottom : Math.max(bottom, rect.bottom)
      }
    }
    node = walker.nextNode()
  }
  return bottom
}

function inspectRowState(row: HTMLElement): { stacked: boolean; axis: "row" | "column" } | null {
  if (!isElementVisible(row)) return null
  const style = getComputedStyle(row)
  if (!style.display.includes("flex")) return null
  const label = row.querySelector<HTMLElement>('[data-slot="label"]')
  if (!label || !isElementVisible(label)) return null
  const control = Array.from(row.querySelectorAll<HTMLElement>(INTERACTIVE_CONTROL_SELECTOR))
    .find((candidate) => candidate !== label && !label.contains(candidate) && isElementVisible(candidate))
  if (!control) return null
  const labelRect = label.getBoundingClientRect()
  const controlRect = control.getBoundingClientRect()
  if (labelRect.width <= 0 || controlRect.width <= 0) return null
  const stacked = controlRect.top >= labelRect.bottom - 1
  const axis: "row" | "column" = style.flexDirection.startsWith("column") ? "column" : "row"
  return { stacked, axis }
}

/**
 * Group-Level Responsive Parity (All-or-Nothing Wrapping):
 * Sibling label+control rows inside the same group container must wrap together —
 * never half-stacked and half-inline at the same container width.
 */
export function checkGroupResponsiveParity(
  root: ParentNode,
  stage: string,
): LayoutParityViolation[] {
  const violations: LayoutParityViolation[] = []
  const seenGroups = new Set<HTMLElement>()

  for (const auditRoot of collectAuditRoots(root)) {
    const candidates = new Set<HTMLElement>()
    for (const explicit of auditRoot.querySelectorAll<HTMLElement>(
      '[data-slot$="-settings-group"], [data-responsive-parity-group]',
    )) {
      candidates.add(explicit)
    }
    for (const label of auditRoot.querySelectorAll<HTMLElement>('[data-slot="label"]')) {
      const row = label.closest<HTMLElement>("div, li, fieldset")
      const group = row?.parentElement
      if (group && group instanceof HTMLElement && group.children.length >= 2) {
        candidates.add(group)
      }
    }

    for (const group of candidates) {
      if (seenGroups.has(group) || !isElementVisible(group)) continue
      seenGroups.add(group)
      const rowStates: Array<{ row: HTMLElement; stacked: boolean; axis: "row" | "column" }> = []
      for (const child of Array.from(group.children)) {
        if (!(child instanceof HTMLElement)) continue
        const state = inspectRowState(child)
        if (state) rowStates.push({ row: child, ...state })
      }
      if (rowStates.length < 2) continue
      const stackedCount = rowStates.filter((r) => r.stacked).length
      const columnCount = rowStates.filter((r) => r.axis === "column").length
      if (
        (stackedCount > 0 && stackedCount < rowStates.length)
        || (columnCount > 0 && columnCount < rowStates.length)
      ) {
        violations.push({
          stage,
          kind: "group-responsive-parity",
          selector: describeElement(group),
          detail:
            `${stackedCount}/${rowStates.length} rows stacked, ${columnCount}/${rowStates.length} column-axis `
            + "(sibling rows in one group must wrap all-or-nothing)",
        })
      }
    }
  }
  return violations
}

/**
 * TabsTrigger Inline Numeric Count Baseline Alignment:
 * Inline numeric counts rendered beside a label inside `<TabsTrigger>` with a smaller font size
 * (excluding pill badges like `<TabsCount>`) must share text baseline alignment (`align-items: baseline`).
 */
export function checkTabsTriggerInlineCountBaseline(
  root: ParentNode,
  stage: string,
): LayoutParityViolation[] {
  const violations: LayoutParityViolation[] = []
  const seenTriggers = new Set<HTMLElement>()

  for (const auditRoot of collectAuditRoots(root)) {
    for (const trigger of auditRoot.querySelectorAll<HTMLElement>('[data-slot="tabs-trigger"]')) {
      if (seenTriggers.has(trigger) || !isElementVisible(trigger)) continue
      seenTriggers.add(trigger)

      const countCandidates = Array.from(trigger.querySelectorAll<HTMLElement>("span, small, em"))
        .filter((el) => {
          if (!isElementVisible(el)) return false
          if (el.matches('[data-slot="tabs-count"]') || el.closest('[data-slot="tabs-count"]')) return false
          if (el.children.length > 0) return false
          const text = (el.textContent ?? "").trim()
          if (!NUMERIC_COUNT_RE.test(text)) return false
          const style = getComputedStyle(el)
          // Exclude circular/pill badge chips (those intentionally center-align inside a filled pill).
          if (hasVisibleBackground(style.backgroundColor) && parsePx(style.borderTopLeftRadius) >= 6) {
            return false
          }
          return true
        })

      for (const countEl of countCandidates) {
        const parent = countEl.parentElement
        if (!parent || !trigger.contains(parent)) continue
        const labelEl = Array.from(parent.children).find((sibling): sibling is HTMLElement => {
          if (!(sibling instanceof HTMLElement) || sibling === countEl) return false
          if (!isElementVisible(sibling)) return false
          const text = (sibling.textContent ?? "").trim()
          return text.length > 0 && !NUMERIC_COUNT_RE.test(text)
        })
        if (!labelEl) continue

        const labelStyle = getComputedStyle(labelEl)
        const countStyle = getComputedStyle(countEl)
        const parentStyle = getComputedStyle(parent)
        const labelFontPx = parsePx(labelStyle.fontSize)
        const countFontPx = parsePx(countStyle.fontSize)
        if (Math.abs(labelFontPx - countFontPx) < 0.5) continue

        const labelRect = labelEl.getBoundingClientRect()
        const countRect = countEl.getBoundingClientRect()
        if (Math.abs(labelRect.top - countRect.top) >= Math.max(labelRect.height, countRect.height)) {
          continue
        }

        const isFlexBaseline = parentStyle.display.includes("flex") && parentStyle.alignItems === "baseline"
        if (isFlexBaseline) continue

        const labelBottom = measureTextBottom(labelEl)
        const countBottom = measureTextBottom(countEl)
        const baselineDelta = labelBottom !== null && countBottom !== null
          ? Math.abs(labelBottom - countBottom)
          : Math.abs(labelRect.bottom - countRect.bottom)
        if (baselineDelta > 1.2 || (parentStyle.display.includes("flex") && parentStyle.alignItems === "center")) {
          violations.push({
            stage,
            kind: "tabs-count-baseline",
            selector: describeElement(trigger),
            detail:
              `label(${labelFontPx}px) vs count(${countFontPx}px) share flex align-items=${parentStyle.alignItems} `
              + `(text-bottom delta=${baselineDelta.toFixed(1)}px; wrap label+count with align-items: baseline)`,
          })
        }
      }
    }
  }
  return violations
}
