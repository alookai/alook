import type { Page } from "@playwright/test"
import { expect } from "./case-fixture"

export type SkeletonContinuityReport = {
  distinctSkeletonGroupMounts: number
  maxVerticalShiftPx: number
  cls: number
  clsSources: string[]
  phaseDelays: string[]
}

type LayoutShiftSourceLike = {
  node?: Node | null
  previousRect?: DOMRectReadOnly
  currentRect?: DOMRectReadOnly
}

type LayoutShiftEntryLike = PerformanceEntry & {
  value?: number
  hadRecentInput?: boolean
  sources?: ReadonlyArray<LayoutShiftSourceLike>
}

type ObserverState = {
  seenGroups: Set<HTMLElement>
  phaseDelays: Set<string>
  minRelativeTop: number | null
  maxRelativeTop: number | null
  cls: number
  clsSources: string[]
  emptyFramesAfterSkeleton: number
  clsFrozen: boolean
  rafId: number | null
  stopped: boolean
  mutationObserver: MutationObserver
  perfObserver: PerformanceObserver | null
}

declare global {
  interface Window {
    __alookSkeletonContinuityObservers?: Map<string, ObserverState>
  }
}

export async function startSkeletonContinuityObserver(
  page: Page,
  options: {
    containerSelector?: string
    scrollerSelector: string
    groupSelector?: string
    rowSelector?: string
  },
): Promise<string> {
  const handleId = `sk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  await page.evaluate(({ id, containerSelector, scrollerSelector, groupSelector, rowSelector }) => {
    const registry = window.__alookSkeletonContinuityObservers ?? new Map<string, ObserverState>()
    window.__alookSkeletonContinuityObservers = registry

    const seenGroups = new Set<HTMLElement>()
    const phaseDelays = new Set<string>()
    const state: ObserverState = {
      seenGroups,
      phaseDelays,
      minRelativeTop: null,
      maxRelativeTop: null,
      cls: 0,
      clsSources: [],
      emptyFramesAfterSkeleton: 0,
      clsFrozen: false,
      rafId: null,
      stopped: false,
      mutationObserver: null as unknown as MutationObserver,
      perfObserver: null,
    }

    const describeNode = (node: Node | null | undefined): string => {
      if (!node) return "detached"
      if (node.nodeType !== Node.ELEMENT_NODE) return node.nodeName.toLowerCase()
      const el = node as HTMLElement
      const parts = [el.tagName.toLowerCase()]
      const testId = el.getAttribute("data-testid")
      const slot = el.getAttribute("data-slot")
      if (testId) parts.push(`[data-testid="${testId}"]`)
      if (slot) parts.push(`[data-slot="${slot}"]`)
      const clsName = typeof el.className === "string" ? el.className.trim().split(/\s+/).slice(0, 3).join(".") : ""
      if (!testId && !slot && clsName) parts.push(`.${clsName}`)
      return parts.join("")
    }

    const sample = (fromRaf: boolean) => {
      const root: Document | HTMLElement | null = containerSelector
        ? document.querySelector<HTMLElement>(containerSelector)
        : document
      if (!root) return
      const scroller = root.querySelector<HTMLElement>(scrollerSelector)
      if (!scroller) {
        if (fromRaf && seenGroups.size > 0) {
          state.emptyFramesAfterSkeleton += 1
          if (state.emptyFramesAfterSkeleton >= 2) state.clsFrozen = true
        }
        return
      }

      const groups = scroller.querySelectorAll<HTMLElement>(groupSelector)
      for (const group of groups) {
        seenGroups.add(group)
        const delay = group.style.getPropertyValue("--skeleton-phase-delay").trim()
        if (delay) phaseDelays.add(delay)
      }

      if (groups.length > 0) {
        state.emptyFramesAfterSkeleton = 0
        state.clsFrozen = false
      } else if (fromRaf && seenGroups.size > 0) {
        state.emptyFramesAfterSkeleton += 1
        if (state.emptyFramesAfterSkeleton >= 2) state.clsFrozen = true
      }

      const firstGroup = groups[0]
      if (!firstGroup) return
      const firstRow = firstGroup.querySelector<HTMLElement>(rowSelector)
      if (!firstRow) return
      const scrollerRect = scroller.getBoundingClientRect()
      const rowRect = firstRow.getBoundingClientRect()
      if (scrollerRect.height <= 0 || rowRect.height <= 0) return

      // Measure row vertical offset relative to its scroller container so
      // GPU-composited container slides (translate3d) do not register as
      // layout jumps while capsuleHeight / padding / footer jumps do.
      const relativeTop = rowRect.top - scrollerRect.top
      state.minRelativeTop = state.minRelativeTop === null ? relativeTop : Math.min(state.minRelativeTop, relativeTop)
      state.maxRelativeTop = state.maxRelativeTop === null ? relativeTop : Math.max(state.maxRelativeTop, relativeTop)
    }

    const tick = () => {
      if (state.stopped) return
      sample(true)
      state.rafId = requestAnimationFrame(tick)
    }

    const mutationObserver = new MutationObserver(() => {
      if (!state.stopped) sample(false)
    })
    const observeTarget: Node = document.body ?? document.documentElement ?? document
    mutationObserver.observe(observeTarget, { childList: true, subtree: true })
    state.mutationObserver = mutationObserver

    if (typeof PerformanceObserver !== "undefined") {
      try {
        const perfObserver = new PerformanceObserver((list) => {
          if (state.stopped || state.clsFrozen) return
          for (const entry of list.getEntries() as LayoutShiftEntryLike[]) {
            if (!entry.hadRecentInput && typeof entry.value === "number" && entry.value > 0) {
              state.cls += entry.value
              if (state.clsSources.length < 12) {
                const sources = (entry.sources ?? []).slice(0, 3).map((source) => {
                  const prevTop = source.previousRect ? Math.round(source.previousRect.top) : "?"
                  const currTop = source.currentRect ? Math.round(source.currentRect.top) : "?"
                  return `${describeNode(source.node)}(y:${prevTop}->${currTop})`
                })
                state.clsSources.push(
                  `${Math.round(entry.value * 10000) / 10000}:${sources.length > 0 ? sources.join(",") : "no-sources"}`,
                )
              }
            }
          }
        })
        perfObserver.observe({ type: "layout-shift", buffered: false })
        state.perfObserver = perfObserver
      } catch {
        // layout-shift may be unavailable in some engines
      }
    }

    sample(false)
    state.rafId = requestAnimationFrame(tick)
    registry.set(id, state)
  }, {
    id: handleId,
    containerSelector: options.containerSelector ?? null,
    scrollerSelector: options.scrollerSelector,
    groupSelector: options.groupSelector ?? "[data-skeleton-group]",
    rowSelector: options.rowSelector ?? '[data-slot="skeleton"]',
  })
  return handleId
}

export async function finishSkeletonContinuityObserver(
  page: Page,
  handleId: string,
): Promise<SkeletonContinuityReport> {
  return page.evaluate((id) => {
    const registry = window.__alookSkeletonContinuityObservers
    const state = registry?.get(id)
    if (!state) {
      return {
        distinctSkeletonGroupMounts: 0,
        maxVerticalShiftPx: 0,
        cls: 0,
        clsSources: [],
        phaseDelays: [],
      }
    }
    state.stopped = true
    if (state.rafId !== null) cancelAnimationFrame(state.rafId)
    state.mutationObserver.disconnect()
    state.perfObserver?.disconnect()
    registry?.delete(id)
    const maxVerticalShiftPx =
      state.minRelativeTop !== null && state.maxRelativeTop !== null
        ? Math.round((state.maxRelativeTop - state.minRelativeTop) * 100) / 100
        : 0
    return {
      distinctSkeletonGroupMounts: state.seenGroups.size,
      maxVerticalShiftPx,
      cls: Math.round(state.cls * 10000) / 10000,
      clsSources: [...state.clsSources],
      phaseDelays: [...state.phaseDelays],
    }
  }, handleId)
}

export function expectSkeletonContinuity(
  report: SkeletonContinuityReport,
  label: string,
  options: {
    minMounts?: number
    maxMounts?: number
    maxShiftPx?: number
    maxCls?: number
    requirePhaseDelay?: boolean
  } = {},
): void {
  const {
    maxMounts = 1,
    maxShiftPx = 1,
    maxCls = 0.001,
    requirePhaseDelay = false,
    minMounts = requirePhaseDelay ? 1 : 0,
  } = options
  expect(report.distinctSkeletonGroupMounts, `${label}: minimum [data-skeleton-group] mounts`).toBeGreaterThanOrEqual(minMounts)
  expect(report.distinctSkeletonGroupMounts, `${label}: distinct [data-skeleton-group] mounts`).toBeLessThanOrEqual(maxMounts)
  expect(report.maxVerticalShiftPx, `${label}: max skeleton vertical shift (px)`).toBeLessThanOrEqual(maxShiftPx)
  const clsDetail = report.clsSources.length > 0 ? ` [sources: ${report.clsSources.join("; ")}]` : ""
  expect(report.cls, `${label}: layout-shift CLS${clsDetail}`).toBeLessThanOrEqual(maxCls)
  if (requirePhaseDelay) {
    expect(report.phaseDelays.length, `${label}: global shimmer --skeleton-phase-delay stamped`).toBeGreaterThan(0)
    for (const delay of report.phaseDelays) {
      expect(delay, `${label}: --skeleton-phase-delay format`).toMatch(/^(?:-\d+ms|0ms)$/)
    }
  }
}
