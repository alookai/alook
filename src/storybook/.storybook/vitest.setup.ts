import type { ReactRenderer } from "@storybook/nextjs-vite"
import type { StoryContext } from "storybook/internal/types"
import { afterEach as vitestAfterEach } from "vitest"
import { page, userEvent } from "vitest/browser"
import { clearMessageListHeightCache } from "@/components/community/messages/list/message-list-height-cache"
import { countUtilitiesLayerSheets } from "../audit/focus-geometry-audit"
import { resetStoryLocaleState } from "../audit/story-locale-reset"
import {
  createPerformanceMetricsCollector,
  createRuntimeHygieneCollector,
  runUniversalStoryAudit,
  type KeyboardFocusGeometryViolation,
  type PerformanceMetricsCollector,
  type RoundedChildCornerClippingViolation,
  type RuntimeHygieneCollector,
  type UniversalStoryAuditReport,
} from "../audit/universal-story-audit"

type StoryAuditParameters = {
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
  allowConsoleErrorPatterns?: Array<string | RegExp>
  allowFailedAssetPatterns?: Array<string | RegExp>
}

async function primeChromiumKeyboardFocusVisible(container?: HTMLElement): Promise<void> {
  const inPopup = Boolean(container && container.isConnected)
  const host = inPopup ? container! : document.body
  const beforePrime = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const sentinelA = document.createElement("button")
  const sentinelB = document.createElement("button")
  const stopTabCapture = (event: KeyboardEvent) => {
    if (event.key === "Tab" && (event.target === sentinelA || event.target === sentinelB)) {
      event.stopImmediatePropagation()
    }
  }
  for (const node of [sentinelA, sentinelB]) {
    node.type = "button"
    node.setAttribute("data-storybook-focus-primer", "true")
    node.setAttribute("aria-hidden", "true")
    node.style.cssText =
      "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none;margin:0;padding:0;border:0;"
    host.appendChild(node)
  }
  if (inPopup) {
    window.addEventListener("keydown", stopTabCapture, true)
    window.addEventListener("keyup", stopTabCapture, true)
  }
  try {
    sentinelA.focus({ preventScroll: true })
    await userEvent.tab()
  } finally {
    if (inPopup) {
      window.removeEventListener("keydown", stopTabCapture, true)
      window.removeEventListener("keyup", stopTabCapture, true)
      if (beforePrime && beforePrime.isConnected && host.contains(beforePrime)) {
        beforePrime.focus({ preventScroll: true })
      }
      // Flush microtasks so Base UI FloatingFocusManager's focusout handler still sees
      // sentinelA/sentinelB connected inside `host` before we detach them.
      await Promise.resolve()
      await Promise.resolve()
    }
    sentinelA.remove()
    sentinelB.remove()
  }
}

function formatRoundedCornerClipSample(sample: RoundedChildCornerClippingViolation): string {
  const targetId = sample.targetTestId
    ? `[data-testid="${sample.targetTestId}"]`
    : sample.targetSlot
      ? `[data-slot="${sample.targetSlot}"]`
      : sample.targetRole
        ? `[role="${sample.targetRole}"]`
        : ""
  const label = sample.targetLabel ? `("${sample.targetLabel}")` : ""
  return `[${sample.stage}] ${sample.targetTag}${targetId}${label} maxClip=${sample.maxClipDepthPx}px (${sample.detail})`
}

function formatKeyboardFocusViolationSample(sample: KeyboardFocusGeometryViolation): string {
  const targetId = sample.targetTestId
    ? `[data-testid="${sample.targetTestId}"]`
    : sample.targetSlot
      ? `[data-slot="${sample.targetSlot}"]`
      : sample.targetLabel
        ? `("${sample.targetLabel}")`
        : ""
  return `[${sample.stage}] ${sample.kind}: ${sample.targetTag}${targetId} ring=${sample.focusRingSummary} (${sample.detail})`
}

type ActiveAuditState = {
  startedAt: number
  externalBodyNodesBefore: number
  runtime: RuntimeHygieneCollector
  perf: PerformanceMetricsCollector
}

function countExternalBodyNodes(canvas?: HTMLElement | null): number {
  const root = canvas ?? document.getElementById("storybook-root")
  const total = document.body.querySelectorAll("*").length
  const insideRoot = root ? root.querySelectorAll("*").length + 1 : 0
  return Math.max(0, total - insideRoot)
}

const MAX_SAFE_DOM_NODES = 25_000

let activeAudit: ActiveAuditState | null = null
let lastStoryAuditReport: UniversalStoryAuditReport | null = null

vitestAfterEach(({ task }) => {
  if (!lastStoryAuditReport) return
  const meta = task.meta as {
    storyId?: string
    alookAuditReport?: UniversalStoryAuditReport
  }
  if (!meta.storyId || meta.storyId === lastStoryAuditReport.storyId) {
    meta.alookAuditReport = lastStoryAuditReport
  }
  lastStoryAuditReport = null
})

const EXPECTED_FRAMEWORK_CONSOLE_ERRORS: readonly RegExp[] = [
  /Encountered a script tag while rendering React component\./,
]

function matchesAnyPattern(value: string, patterns: Array<string | RegExp> | undefined): boolean {
  if (!patterns || patterns.length === 0) return false
  return patterns.some((p) => (typeof p === "string" ? value.includes(p) : p.test(value)))
}

;(globalThis as {
  __alookStoryAuditHooks?: {
    beforeEach: (context?: StoryContext<ReactRenderer>) => () => void
    afterEach: (context: StoryContext<ReactRenderer>) => Promise<void>
  }
}).__alookStoryAuditHooks = {
  beforeEach(context) {
    resetStoryLocaleState()
    clearMessageListHeightCache()
    activeAudit?.runtime.dispose()
    activeAudit?.perf.dispose()
    const isFullscreen = context?.parameters?.layout === "fullscreen"
    const prevBodyPadding = document.body.style.padding
    if (!isFullscreen) {
      document.body.style.padding = "1rem"
    }
    activeAudit = {
      startedAt: performance.now(),
      externalBodyNodesBefore: countExternalBodyNodes(),
      runtime: createRuntimeHygieneCollector(),
      perf: createPerformanceMetricsCollector(),
    }
    return () => {
      resetStoryLocaleState()
      document.body.style.padding = prevBodyPadding
      activeAudit?.runtime.dispose()
      activeAudit?.perf.dispose()
      activeAudit = null
    }
  },
  async afterEach(context) {
    const state = activeAudit
    const mountDurationMs = state ? performance.now() - state.startedAt : 0
    const auditParams = (context.parameters?.audit ?? {}) as StoryAuditParameters
    const hasPinnedViewport = Boolean(
      context.globals?.viewport &&
      typeof context.globals.viewport === "object" &&
      "value" in context.globals.viewport &&
      (context.globals.viewport as { value?: unknown }).value,
    )

    const canvas = context.canvasElement instanceof HTMLElement ? context.canvasElement : undefined
    const isFoundationStory = context.title.startsWith("Web/Foundations/")
    const enforceTouchTargetAudit = auditParams.enforceTouchTargetAudit ?? isFoundationStory
    const enforceThemePackParityAudit = auditParams.enforceThemePackParityAudit ?? isFoundationStory
    const report = await runUniversalStoryAudit({
      storyId: context.id,
      title: context.title,
      name: context.name,
      theme: context.globals?.theme === "dark" ? "dark" : "light",
      root: canvas,
      setViewport: (width, height) => page.viewport(width, height),
      primeKeyboardFocus: primeChromiumKeyboardFocusVisible,
      initialViewport: { width: 1200, height: 800 },
      skipViewportPerturbations: auditParams.skipViewportPerturbations ?? hasPinnedViewport,
      skipHorizontalOverflowCheck: auditParams.skipHorizontalOverflowCheck ?? false,
      skipBrokenImageCheck: auditParams.skipBrokenImageCheck ?? false,
      skipLucideIconBorderRadiusCheck: auditParams.skipLucideIconBorderRadiusCheck ?? false,
      skipRoundedChildCornerClipCheck: auditParams.skipRoundedChildCornerClipCheck ?? false,
      skipKeyboardFocusGeometryCheck: auditParams.skipKeyboardFocusGeometryCheck ?? false,
      skipThemeParity: auditParams.skipThemeParity ?? false,
      enforceTouchTargetAudit,
      skipTouchTargetAudit: auditParams.skipTouchTargetAudit ?? !enforceTouchTargetAudit,
      enforceThemePackParityAudit,
      skipThemePackParityAudit: auditParams.skipThemePackParityAudit ?? !enforceThemePackParityAudit,
      mountDurationMs,
      runtimeCollector: state?.runtime,
      performanceCollector: state?.perf,
    })

    if (state && (canvas ?? document).querySelector("[data-message-rows]")) {
      report.performance.domNodeDeltaAfterUnmount = Math.max(
        0,
        countExternalBodyNodes(canvas) - state.externalBodyNodesBefore,
      )
    }

    const filteredConsoleErrors = report.runtime.consoleErrors.filter(
      (msg) =>
        !EXPECTED_FRAMEWORK_CONSOLE_ERRORS.some((pattern) => pattern.test(msg)) &&
        !matchesAnyPattern(msg, auditParams.allowConsoleErrorPatterns),
    )
    const filteredFailedAssets = report.runtime.failedAssetResponses.filter(
      (item) => !matchesAnyPattern(item.url, auditParams.allowFailedAssetPatterns),
    )
    report.runtime.consoleErrors = filteredConsoleErrors
    report.runtime.failedAssetResponses = filteredFailedAssets

    const hardFailures: string[] = []
    if (report.runtime.pageErrors.length > 0) {
      hardFailures.push(`pageerror: ${report.runtime.pageErrors.join(" | ")}`)
    }
    if (report.runtime.unhandledRejections.length > 0) {
      hardFailures.push(`unhandledrejection: ${report.runtime.unhandledRejections.join(" | ")}`)
    }
    if (report.runtime.consoleErrors.length > 0) {
      hardFailures.push(`console.error: ${report.runtime.consoleErrors.join(" | ")}`)
    }
    if (report.runtime.failedAssetResponses.length > 0) {
      hardFailures.push(
        `failed assets: ${report.runtime.failedAssetResponses.map((r) => `${r.status} ${r.url}`).join(" | ")}`,
      )
    }
    if (report.geometry.virtualRowOverlaps.length > 0) {
      const sample = report.geometry.virtualRowOverlaps[0]!
      hardFailures.push(
        `virtual row overlap (${report.geometry.virtualRowOverlaps.length}): [${sample.stage}] row ${sample.nextIndex} top=${sample.nextTop} < row ${sample.prevIndex} bottom=${sample.prevBottom}`,
      )
    }
    if (report.geometry.actionBarViolations.length > 0) {
      const sample = report.geometry.actionBarViolations[0]!
      hardFailures.push(
        `action bar bounds (${report.geometry.actionBarViolations.length}): [${sample.stage}] ${sample.reason} bar=[${sample.barTop},${sample.barBottom}] wrapper=[${sample.wrapperTop},${sample.wrapperBottom}]`,
      )
    }
    if (report.geometry.brokenImages.length > 0) {
      hardFailures.push(
        `broken images: ${report.geometry.brokenImages.map((img) => (img.reason ? `${img.src} (${img.reason})` : img.src)).join(" | ")}`,
      )
    }
    if (report.geometry.lucideIconBorderRadiusViolations.length > 0) {
      const sample = report.geometry.lucideIconBorderRadiusViolations[0]!
      hardFailures.push(
        `lucide icon border-radius (${report.geometry.lucideIconBorderRadiusViolations.length}): [${sample.stage}] svg.${sample.iconClass}${sample.testId ? `[data-testid="${sample.testId}"]` : ""} has border-radius=${sample.borderRadius}`,
      )
    }
    if (report.geometry.roundedChildCornerClipViolations.length > 0) {
      const sample = report.geometry.roundedChildCornerClipViolations[0]!
      hardFailures.push(
        `rounded child corner clipping (${report.geometry.roundedChildCornerClipViolations.length}): ${formatRoundedCornerClipSample(sample)}`,
      )
    }
    if (report.geometry.keyboardFocusViolations.length > 0) {
      const sample = report.geometry.keyboardFocusViolations[0]!
      hardFailures.push(
        `keyboard focus geometry (${report.geometry.keyboardFocusViolations.length}): ${formatKeyboardFocusViolationSample(sample)}`,
      )
    }
    if (enforceTouchTargetAudit && report.geometry.touchTargetViolations.length > 0) {
      const sample = report.geometry.touchTargetViolations[0]!
      hardFailures.push(
        `mobile touch target (${report.geometry.touchTargetViolations.length}): [${sample.stage}] ${sample.kind} ${sample.selector} visual=${sample.visualSize} effective=${sample.effectiveSize} (${sample.detail})`,
      )
    }
    if (enforceThemePackParityAudit && report.geometry.themePackParityViolations.length > 0) {
      const sample = report.geometry.themePackParityViolations[0]!
      hardFailures.push(
        `clean-warm vs technostalgia parity (${report.geometry.themePackParityViolations.length}): [${sample.stage}] ${sample.kind} ${sample.selector} cw=${sample.cleanWarmValue} tn=${sample.technostalgiaValue} (${sample.detail})`,
      )
    }
    if (report.geometry.layoutParityViolations.length > 0) {
      const sample = report.geometry.layoutParityViolations[0]!
      const count = report.geometry.layoutParityViolations.length
      hardFailures.push(
        `layout parity (${count}): [${sample.stage}] ${sample.kind} ${sample.selector} (${sample.detail})`,
      )
    }
    if (report.performance.domNodeCount > MAX_SAFE_DOM_NODES) {
      hardFailures.push(
        `excessive DOM nodes: ${report.performance.domNodeCount} exceeds ceiling ${MAX_SAFE_DOM_NODES}`,
      )
    }
    const utilitiesLayerSheets = countUtilitiesLayerSheets()
    if (utilitiesLayerSheets > 1) {
      hardFailures.push(
        `duplicate @layer utilities stylesheets (${utilitiesLayerSheets}): `
        + "every route *-utilities.css must be stubbed to preview/empty.css",
      )
    }
    if (report.themeParity.checked) {
      if (!report.themeParity.lightTokensResolved) {
        hardFailures.push(`missing light theme tokens: ${report.themeParity.missingLightTokens.join(", ")}`)
      }
      if (!report.themeParity.darkTokensResolved) {
        hardFailures.push(`missing dark theme tokens: ${report.themeParity.missingDarkTokens.join(", ")}`)
      }
      if (report.themeParity.darkVirtualRowOverlaps.length > 0) {
        const sample = report.themeParity.darkVirtualRowOverlaps[0]!
        hardFailures.push(
          `dark theme virtual row overlap: row ${sample.nextIndex} top=${sample.nextTop} < row ${sample.prevIndex} bottom=${sample.prevBottom}`,
        )
      }
      if (report.themeParity.darkActionBarViolations.length > 0) {
        const sample = report.themeParity.darkActionBarViolations[0]!
        hardFailures.push(
          `dark theme action bar bounds: ${sample.reason} bar=[${sample.barTop},${sample.barBottom}] wrapper=[${sample.wrapperTop},${sample.wrapperBottom}]`,
        )
      }
      if (report.themeParity.darkLucideIconBorderRadiusViolations.length > 0) {
        const sample = report.themeParity.darkLucideIconBorderRadiusViolations[0]!
        hardFailures.push(
          `dark theme lucide icon border-radius (${report.themeParity.darkLucideIconBorderRadiusViolations.length}): svg.${sample.iconClass}${sample.testId ? `[data-testid="${sample.testId}"]` : ""} has border-radius=${sample.borderRadius}`,
        )
      }
      if (report.themeParity.darkRoundedChildCornerClipViolations.length > 0) {
        const sample = report.themeParity.darkRoundedChildCornerClipViolations[0]!
        hardFailures.push(
          `dark theme rounded child corner clipping (${report.themeParity.darkRoundedChildCornerClipViolations.length}): ${formatRoundedCornerClipSample(sample)}`,
        )
      }
      if (report.themeParity.darkKeyboardFocusViolations.length > 0) {
        const sample = report.themeParity.darkKeyboardFocusViolations[0]!
        hardFailures.push(
          `dark theme keyboard focus geometry (${report.themeParity.darkKeyboardFocusViolations.length}): ${formatKeyboardFocusViolationSample(sample)}`,
        )
      }
      if (report.themeParity.parityViolations.length > 0) {
        const sample = report.themeParity.parityViolations[0]!
        hardFailures.push(
          `light-vs-dark parity (${report.themeParity.parityViolations.length}): [${sample.kind}] ${sample.selector} ${sample.property} light=${sample.lightValue} dark=${sample.darkValue} (${sample.detail})`,
        )
      }
    }

    lastStoryAuditReport = report

    context.reporting.addReport({
      type: "alook-audit",
      version: 1,
      result: report,
      status: hardFailures.length === 0 ? "passed" : "failed",
    })

    if (hardFailures.length > 0) {
      throw new Error(`[storybook-audit] ${context.id} failed:\n- ${hardFailures.join("\n- ")}`)
    }
  },
}
