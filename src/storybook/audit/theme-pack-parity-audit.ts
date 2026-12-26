import { installThemeParityTransitionFreeze } from "./theme-parity-audit"
import {
  computeEffectiveHitBox,
  getMinTouchWidthPx,
  MIN_TOUCH_TARGET_PX,
  TOUCH_GEOMETRY_EPSILON_PX,
  type TouchAuditRoot,
} from "./touch-target-audit"

export type ThemePackParityViolationKind =
  | "affordance-hidden"
  | "height-collapsed"
  | "touch-target-crushed"

export type ThemePackParityViolation = {
  stage: string
  kind: ThemePackParityViolationKind
  selector: string
  cleanWarmValue: string
  technostalgiaValue: string
  detail: string
}

type PackElementMetrics = {
  selector: string
  visible: boolean
  visualWidth: number
  visualHeight: number
  effectiveWidth: number
  effectiveHeight: number
}

const PACK_CONTROL_SELECTOR = [
  "button:not(:disabled)",
  '[role="tab"]:not([aria-disabled="true"])',
  '[role="switch"]:not([aria-disabled="true"])',
  '[role="checkbox"]:not([aria-disabled="true"])',
  '[role="radio"]:not([aria-disabled="true"])',
  '[role="combobox"]:not([aria-disabled="true"])',
  '[role="menuitem"]:not([aria-disabled="true"])',
  '[role="option"]:not([aria-disabled="true"])',
  '[data-slot="tabs-list"]',
  '[data-slot="slider-control"]',
  'input:not(:disabled):not([type="hidden"])',
  "textarea:not(:disabled)",
].join(", ")

const TECHNOSTALGIA_CLASS = "alook-tn"

function describeNode(el: HTMLElement): string {
  const tag = el.tagName.toLowerCase()
  const testId = el.getAttribute("data-testid")
  if (testId) return `${tag}[data-testid="${testId}"]`
  const slot = el.getAttribute("data-slot")
  if (slot) return `${tag}[data-slot="${slot}"]`
  const role = el.getAttribute("role")
  if (role) return `${tag}[role="${role}"]`
  return tag
}

function waitFrames(count = 2): Promise<void> {
  return new Promise((resolve) => {
    let remaining = Math.max(1, count)
    const tick = () => {
      remaining -= 1
      if (remaining <= 0) resolve()
      else requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
}

function capturePackMetrics(scope: TouchAuditRoot): Map<HTMLElement, PackElementMetrics> {
  const result = new Map<HTMLElement, PackElementMetrics>()
  for (const el of scope.querySelectorAll<HTMLElement>(PACK_CONTROL_SELECTOR)) {
    if (!el.isConnected || el.getAttribute("aria-hidden") === "true" || el.closest('[aria-hidden="true"], [data-storybook-focus-primer]')) {
      continue
    }
    if (el.tagName === "INPUT" && el.closest('[data-slot="slider-thumb"]')) continue
    const style = window.getComputedStyle(el)
    const rect = el.getBoundingClientRect()
    const visible = style.display !== "none" && style.visibility !== "hidden" && Number.parseFloat(style.opacity) > 0.05 && rect.width > 0.5 && rect.height > 0.5
    const hit = visible ? computeEffectiveHitBox(el) : null
    result.set(el, {
      selector: describeNode(el),
      visible,
      visualWidth: rect.width,
      visualHeight: rect.height,
      effectiveWidth: hit?.effective.width ?? 0,
      effectiveHeight: hit?.effective.height ?? 0,
    })
  }
  return result
}

export function compareThemePackMetrics(
  cleanWarm: ReadonlyMap<HTMLElement, PackElementMetrics>,
  technostalgia: ReadonlyMap<HTMLElement, PackElementMetrics>,
  stage: string,
  checkMobileTouch: boolean,
): ThemePackParityViolation[] {
  const violations: ThemePackParityViolation[] = []
  const minTouch = MIN_TOUCH_TARGET_PX - TOUCH_GEOMETRY_EPSILON_PX

  for (const [el, cw] of cleanWarm) {
    const tn = technostalgia.get(el)
    if (!tn) continue
    if (cw.visible !== tn.visible) {
      violations.push({
        stage,
        kind: "affordance-hidden",
        selector: cw.selector,
        cleanWarmValue: cw.visible ? `visible (${Math.round(cw.visualWidth)}x${Math.round(cw.visualHeight)})` : "hidden",
        technostalgiaValue: tn.visible ? `visible (${Math.round(tn.visualWidth)}x${Math.round(tn.visualHeight)})` : "hidden",
        detail: "interactive affordance visibility diverged between Clean Warm and Technostalgia",
      })
      continue
    }
    if (!cw.visible || !tn.visible) continue

    const isContainerSlot = el.getAttribute("data-slot") === "tabs-list"
    if (cw.visualHeight >= 20 && tn.visualHeight < 14) {
      violations.push({
        stage,
        kind: "height-collapsed",
        selector: cw.selector,
        cleanWarmValue: `${Math.round(cw.visualHeight)}px`,
        technostalgiaValue: `${Math.round(tn.visualHeight)}px`,
        detail: "Technostalgia collapsed control height below 14px",
      })
    } else if (tn.visualHeight >= 20 && cw.visualHeight < 14) {
      violations.push({
        stage,
        kind: "height-collapsed",
        selector: cw.selector,
        cleanWarmValue: `${Math.round(cw.visualHeight)}px`,
        technostalgiaValue: `${Math.round(tn.visualHeight)}px`,
        detail: "Clean Warm collapsed control height below 14px",
      })
    }

    if (checkMobileTouch && !isContainerSlot) {
      const minWidth = getMinTouchWidthPx(el) - TOUCH_GEOMETRY_EPSILON_PX
      const cwTouchOk = cw.effectiveWidth >= minWidth && cw.effectiveHeight >= minTouch
      const tnTouchOk = tn.effectiveWidth >= minWidth && tn.effectiveHeight >= minTouch
      if (cwTouchOk && !tnTouchOk) {
        violations.push({
          stage,
          kind: "touch-target-crushed",
          selector: cw.selector,
          cleanWarmValue: `${Math.round(cw.effectiveWidth)}x${Math.round(cw.effectiveHeight)}`,
          technostalgiaValue: `${Math.round(tn.effectiveWidth)}x${Math.round(tn.effectiveHeight)}`,
          detail: "Technostalgia crushed mobile effective touch target below 44px",
        })
      } else if (tnTouchOk && !cwTouchOk) {
        violations.push({
          stage,
          kind: "touch-target-crushed",
          selector: cw.selector,
          cleanWarmValue: `${Math.round(cw.effectiveWidth)}x${Math.round(cw.effectiveHeight)}`,
          technostalgiaValue: `${Math.round(tn.effectiveWidth)}x${Math.round(tn.effectiveHeight)}`,
          detail: "Clean Warm mobile effective touch target fell below 44px",
        })
      }
    }
  }

  return violations
}

export async function checkThemePackParity(
  root: TouchAuditRoot,
  surface: HTMLElement,
  stage: string,
): Promise<ThemePackParityViolation[]> {
  const bodyHadTn = document.body.classList.contains(TECHNOSTALGIA_CLASS)
  const surfaceHadTn = surface.classList.contains(TECHNOSTALGIA_CLASS)
  if (!bodyHadTn && !surfaceHadTn) return []

  const prevPackAttr = surface.getAttribute("data-alook-theme")
  const activeOverlay = document.querySelector<HTMLElement>(
    '[role="dialog"][data-open], [role="alertdialog"][data-open], [data-slot="dialog-content"], [data-slot="sheet-content"], [data-slot="dropdown-menu-content"], [data-slot="context-menu-content"], [data-slot="select-content"]',
  )
  const scope: TouchAuditRoot = activeOverlay && activeOverlay.isConnected ? activeOverlay : root
  const checkMobileTouch = window.innerWidth < 640

  const releaseFreeze = installThemeParityTransitionFreeze()
  try {
    await waitFrames(1)
    const tnSnapshot = capturePackMetrics(scope)

    document.body.classList.remove(TECHNOSTALGIA_CLASS)
    surface.classList.remove(TECHNOSTALGIA_CLASS)
    surface.setAttribute("data-alook-theme", "clean-warm")
    await waitFrames(2)
    const cwSnapshot = capturePackMetrics(scope)

    return compareThemePackMetrics(cwSnapshot, tnSnapshot, stage, checkMobileTouch)
  } finally {
    if (bodyHadTn) document.body.classList.add(TECHNOSTALGIA_CLASS)
    if (surfaceHadTn) surface.classList.add(TECHNOSTALGIA_CLASS)
    if (prevPackAttr === null) surface.removeAttribute("data-alook-theme")
    else surface.setAttribute("data-alook-theme", prevPackAttr)
    await waitFrames(1)
    releaseFreeze()
  }
}
