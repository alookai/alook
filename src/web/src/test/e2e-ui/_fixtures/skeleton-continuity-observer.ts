import type { Page } from "@playwright/test"
import { expect } from "./case-fixture"

export type SkeletonContinuityReport = {
  distinctSkeletonGroupMounts: number
  maxVerticalShiftPx: number
  cls: number
  phaseDelays: string[]
}

type ObserverState = {
  seenGroups: Set<HTMLElement>
  phaseDelays: Set<string>
  minRelativeTop: number | null
  maxRelativeTop: number | null
  cls: number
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
      rafId: null,
      stopped: false,
      mutationObserver: null as unknown as MutationObserver,
      perfObserver: null,
    }

    const sample = () => {
      const root: Document | HTMLElement | null = containerSelector
        ? document.querySelector<HTMLElement>(containerSelector)
        : document
      if (!root) return
      const scroller = root.querySelector<HTMLElement>(scrollerSelector)
      if (!scroller) return

      const groups = scroller.querySelectorAll<HTMLElement>(groupSelector)
      for (const group of groups) {
        seenGroups.add(group)
        const delay = group.style.getPropertyValue("--skeleton-phase-delay").trim()
        if (delay) phaseDelays.add(delay)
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
      sample()
      state.rafId = requestAnimationFrame(tick)
    }

    const mutationObserver = new MutationObserver(() => {
      if (!state.stopped) sample()
    })
    const observeTarget: Node = document.body ?? document.documentElement ?? document
    mutationObserver.observe(observeTarget, { childList: true, subtree: true })
    state.mutationObserver = mutationObserver

    if (typeof PerformanceObserver !== "undefined") {
      try {
        const perfObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries() as Array<PerformanceEntry & { value?: number; hadRecentInput?: boolean }>) {
            if (!entry.hadRecentInput && typeof entry.value === "number") {
              state.cls += entry.value
            }
          }
        })
        perfObserver.observe({ type: "layout-shift", buffered: false })
        state.perfObserver = perfObserver
      } catch {
        // layout-shift may be unavailable in some engines
      }
    }

    sample()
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
  expect(report.cls, `${label}: layout-shift CLS`).toBeLessThanOrEqual(maxCls)
  if (requirePhaseDelay) {
    expect(report.phaseDelays.length, `${label}: global shimmer --skeleton-phase-delay stamped`).toBeGreaterThan(0)
    for (const delay of report.phaseDelays) {
      expect(delay, `${label}: --skeleton-phase-delay format`).toMatch(/^(?:-\d+ms|0ms)$/)
    }
  }
}
