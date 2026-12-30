import { isElementVisible } from "./rounded-corner-clip-audit"

export type LayoutParityViolationKind = "group-responsive-parity" | "tabs-count-baseline"

export type LayoutParityViolation = {
  stage: string
  kind: LayoutParityViolationKind
  selector: string
  detail: string
}

type AuditRoot = Document | HTMLElement

const NUMERIC_COUNT_RE = /^\d+\+?$/
const PRIMARY_CONTROL_SELECTOR =
  '[data-slot="tabs-list"], [role="switch"], [role="combobox"], input, select, textarea'
const INTERACTIVE_CONTROL_SELECTOR = `${PRIMARY_CONTROL_SELECTOR}, button`
const PORTALED_OVERLAY_SELECTOR =
  '[data-slot="popover-content"], [data-slot="dialog-content"], [data-slot="sheet-content"]'

function describeElement(el: HTMLElement): string {
  const testId = el.getAttribute("data-testid")
  if (testId) return `${el.tagName.toLowerCase()}[data-testid="${testId}"]`
  const slot = el.getAttribute("data-slot")
  if (slot) return `${el.tagName.toLowerCase()}[data-slot="${slot}"]`
  return el.id ? `${el.tagName.toLowerCase()}#${el.id}` : el.tagName.toLowerCase()
}

function collectAuditRoots(root: AuditRoot): AuditRoot[] {
  const roots: AuditRoot[] = [root]
  if (typeof document === "undefined") return roots
  for (const portal of document.body.querySelectorAll<HTMLElement>(PORTALED_OVERLAY_SELECTOR)) {
    if (isElementVisible(portal) && !root.contains(portal)) roots.push(portal)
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
  return rgba ? Number.parseFloat(rgba[1]!) > 0.01 : true
}

function measureNodeRangeRect(node: Node): DOMRect {
  const range = document.createRange()
  range.selectNodeContents(node)
  return range.getBoundingClientRect()
}

function measureTextBottom(el: HTMLElement): number | null {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
  let bottom: number | null = null
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node.textContent ?? "").trim()) continue
    const rect = measureNodeRangeRect(node)
    if (rect.width > 0 && rect.height > 0) bottom = bottom === null ? rect.bottom : Math.max(bottom, rect.bottom)
  }
  return bottom
}

function inspectRowState(row: HTMLElement): { stacked: boolean; axis: "row" | "column" } | null {
  if (!isElementVisible(row)) return null
  const style = getComputedStyle(row)
  if (!style.display.includes("flex")) return null
  const labels = Array.from(row.querySelectorAll<HTMLElement>('[data-slot="label"]')).filter(isElementVisible)
  if (labels.length !== 1) return null
  const label = labels[0]!
  const findControl = (selector: string) => Array.from(row.querySelectorAll<HTMLElement>(selector))
    .find((candidate) => candidate !== label && !label.contains(candidate) && isElementVisible(candidate))
  const control = findControl(PRIMARY_CONTROL_SELECTOR) ?? findControl(INTERACTIVE_CONTROL_SELECTOR)
  if (!control) return null
  const labelRect = label.getBoundingClientRect()
  const controlRect = control.getBoundingClientRect()
  if (labelRect.width <= 0 || controlRect.width <= 0) return null
  return {
    stacked: controlRect.top >= labelRect.bottom - 1,
    axis: style.flexDirection.startsWith("column") ? "column" : "row",
  }
}

function findSettingRowForLabel(label: HTMLElement, stopAt: AuditRoot): HTMLElement | null {
  let cursor = label.parentElement
  let bestRow: HTMLElement | null = null
  for (let hops = 0; cursor && cursor !== stopAt && cursor !== document.body && hops < 4; hops += 1) {
    const visibleLabels = Array.from(cursor.querySelectorAll<HTMLElement>('[data-slot="label"]'))
      .filter(isElementVisible)
    if (visibleLabels.length > 1) break
    if (inspectRowState(cursor)) bestRow = cursor
    cursor = cursor.parentElement
  }
  return bestRow
}

export function checkGroupResponsiveParity(root: AuditRoot, stage: string): LayoutParityViolation[] {
  const violations: LayoutParityViolation[] = []
  const seenGroups = new Set<HTMLElement>()
  for (const auditRoot of collectAuditRoots(root)) {
    const candidates = new Set<HTMLElement>(
      auditRoot.querySelectorAll<HTMLElement>('[data-slot$="-settings-group"], [data-responsive-parity-group]'),
    )
    for (const label of auditRoot.querySelectorAll<HTMLElement>('[data-slot="label"]')) {
      const group = findSettingRowForLabel(label, auditRoot)?.parentElement
      if (group instanceof HTMLElement && group.children.length >= 2) candidates.add(group)
    }
    for (const group of candidates) {
      if (seenGroups.has(group) || !isElementVisible(group)) continue
      seenGroups.add(group)
      const rowStates = Array.from(group.children)
        .filter((child): child is HTMLElement => child instanceof HTMLElement)
        .map((child) => inspectRowState(child))
        .filter((state): state is { stacked: boolean; axis: "row" | "column" } => state !== null)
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

export function checkTabsTriggerInlineCountBaseline(root: AuditRoot, stage: string): LayoutParityViolation[] {
  const violations: LayoutParityViolation[] = []
  const seenTriggers = new Set<HTMLElement>()

  for (const auditRoot of collectAuditRoots(root)) {
    for (const trigger of auditRoot.querySelectorAll<HTMLElement>('[data-slot="tabs-trigger"]')) {
      if (seenTriggers.has(trigger) || !isElementVisible(trigger)) continue
      seenTriggers.add(trigger)

      const countCandidates = Array.from(trigger.querySelectorAll<HTMLElement>("span, small, em"))
        .filter((el) => {
          if (!isElementVisible(el) || el.children.length > 0) return false
          if (el.matches('[data-slot="tabs-count"]') || el.closest('[data-slot="tabs-count"]')) return false
          if (!NUMERIC_COUNT_RE.test((el.textContent ?? "").trim())) return false
          const style = getComputedStyle(el)
          return !(hasVisibleBackground(style.backgroundColor) && parsePx(style.borderTopLeftRadius) >= 6)
        })

      for (const countEl of countCandidates) {
        const isLabelText = (raw: string | null) => {
          const t = (raw ?? "").trim()
          return t.length > 0 && !NUMERIC_COUNT_RE.test(t)
        }
        let container = countEl.parentElement
        let countBranch: HTMLElement = countEl
        let labelEl: HTMLElement | undefined
        let labelTextNode: ChildNode | null = null
        for (let hops = 0; container && trigger.contains(container) && hops < 3; hops += 1) {
          labelEl = Array.from(container.children).find((s): s is HTMLElement => (
            s instanceof HTMLElement && s !== countBranch && isElementVisible(s) && isLabelText(s.textContent)
          ))
          labelTextNode = labelEl
            ? null
            : Array.from(container.childNodes).find((n) => (
              n.nodeType === Node.TEXT_NODE && isLabelText(n.textContent)
            )) ?? null
          if (labelEl || labelTextNode) break
          countBranch = container
          container = container.parentElement
        }
        if (!container || (!labelEl && !labelTextNode)) continue

        const labelFontPx = parsePx(getComputedStyle(labelEl ?? container).fontSize)
        const countFontPx = parsePx(getComputedStyle(countEl).fontSize)
        if (Math.abs(labelFontPx - countFontPx) < 0.5) continue

        const labelRect = labelEl ? labelEl.getBoundingClientRect() : measureNodeRangeRect(labelTextNode!)
        const labelBottom = labelEl
          ? measureTextBottom(labelEl)
          : labelRect.width > 0 && labelRect.height > 0 ? labelRect.bottom : null
        const countRect = countEl.getBoundingClientRect()
        if (Math.abs(labelRect.top - countRect.top) >= Math.max(labelRect.height, countRect.height)) continue

        const parentStyle = getComputedStyle(container)
        if (parentStyle.display.includes("flex") && parentStyle.alignItems === "baseline") continue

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
