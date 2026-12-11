import type { ReactRenderer } from "@storybook/nextjs-vite"
import type { StoryContext } from "storybook/internal/types"
import { page } from "vitest/browser"
import {
  createPerformanceMetricsCollector,
  createRuntimeHygieneCollector,
  runUniversalStoryAudit,
  type PerformanceMetricsCollector,
  type RuntimeHygieneCollector,
} from "../audit/universal-story-audit"

type StoryAuditParameters = {
  skipViewportPerturbations?: boolean
  skipHorizontalOverflowCheck?: boolean
  skipBrokenImageCheck?: boolean
  skipLucideIconBorderRadiusCheck?: boolean
  skipThemeParity?: boolean
  allowConsoleErrorPatterns?: Array<string | RegExp>
  allowFailedAssetPatterns?: Array<string | RegExp>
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
    const report = await runUniversalStoryAudit({
      storyId: context.id,
      title: context.title,
      name: context.name,
      theme: context.globals?.theme === "dark" ? "dark" : "light",
      root: canvas,
      setViewport: (width, height) => page.viewport(width, height),
      initialViewport: { width: 1200, height: 800 },
      skipViewportPerturbations: auditParams.skipViewportPerturbations ?? hasPinnedViewport,
      skipHorizontalOverflowCheck: auditParams.skipHorizontalOverflowCheck ?? false,
      skipBrokenImageCheck: auditParams.skipBrokenImageCheck ?? false,
      skipLucideIconBorderRadiusCheck: auditParams.skipLucideIconBorderRadiusCheck ?? false,
      skipThemeParity: auditParams.skipThemeParity ?? false,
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
    if (report.performance.domNodeCount > MAX_SAFE_DOM_NODES) {
      hardFailures.push(
        `excessive DOM nodes: ${report.performance.domNodeCount} exceeds ceiling ${MAX_SAFE_DOM_NODES}`,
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
    }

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
