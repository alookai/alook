import { StrictMode, type MouseEvent } from "react"
import { useTheme } from "next-themes"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import { Logo } from "@/components/brand/logo"
import { ThemeProvider } from "@/components/theme/theme-provider"
import { ThemeToggle } from "@/components/theme/theme-toggle"
import { TooltipProvider } from "@/components/ui/tooltip"
import { preloadThemeRipple } from "@/hooks/use-reduced-motion"
import { triggerThemeSwitchTransitionGuard } from "@/lib/theme/personal-appearance"
import { THEME_MODE_ATTR, THEME_SWITCHING_ATTR } from "@/lib/theme/registry-core"
import {
  THEME_SYSTEM_MEDIA_QUERY,
  resetThemeRippleStateForTest,
  resolveEffectiveThemeMode,
  resolveThemeRippleOrigin,
  runThemeRippleTransition,
  syncRootThemeMode,
} from "@/lib/theme/theme-ripple"

vi.mock("next/image", () => ({
  default: ({ src, alt, width, height }: { src: string; alt: string; width: number; height: number }) => (
    <img src={src} alt={alt} width={width} height={height} />
  ),
}))

type ChangeListener = (event: MediaQueryListEvent) => void

interface ControllableMql {
  media: string
  matches: boolean
  onchange: ((ev: MediaQueryListEvent) => void) | null
  addListener: ReturnType<typeof vi.fn>
  removeListener: ReturnType<typeof vi.fn>
  addEventListener: ReturnType<typeof vi.fn>
  removeEventListener: ReturnType<typeof vi.fn>
  dispatchEvent: ReturnType<typeof vi.fn>
  legacyListeners: Set<ChangeListener>
  eventListeners: Set<EventListenerOrEventListenerObject>
  fireChange(nextMatches: boolean): void
}

function createControllableMql(media: string, initialMatches = false): ControllableMql {
  const legacyListeners = new Set<ChangeListener>()
  const eventListeners = new Set<EventListenerOrEventListenerObject>()
  const mql: ControllableMql = {
    media,
    matches: initialMatches,
    onchange: null,
    legacyListeners,
    eventListeners,
    addListener: vi.fn((fn: ChangeListener | null) => {
      if (fn) legacyListeners.add(fn)
    }),
    removeListener: vi.fn((fn: ChangeListener | null) => {
      if (fn) legacyListeners.delete(fn)
    }),
    addEventListener: vi.fn((type: string, fn: EventListenerOrEventListenerObject | null) => {
      if (type === "change" && fn) eventListeners.add(fn)
    }),
    removeEventListener: vi.fn((type: string, fn: EventListenerOrEventListenerObject | null) => {
      if (type === "change" && fn) eventListeners.delete(fn)
    }),
    dispatchEvent: vi.fn(() => true),
    fireChange(nextMatches: boolean) {
      mql.matches = nextMatches
      const event = { matches: nextMatches, media } as MediaQueryListEvent
      for (const fn of [...legacyListeners]) fn(event)
      for (const listener of [...eventListeners]) {
        if (typeof listener === "function") listener(event)
        else listener.handleEvent(event)
      }
    },
  }
  return mql
}

function makeViewTransition(overrides: Partial<ViewTransition> = {}): ViewTransition {
  return {
    ready: Promise.resolve(),
    finished: Promise.resolve(),
    updateCallbackDone: Promise.resolve(),
    skipTransition: vi.fn(),
    ...overrides,
  } as unknown as ViewTransition
}

function setStartViewTransition(fn: ((cb: () => void) => ViewTransition) | undefined) {
  Object.defineProperty(document, "startViewTransition", { configurable: true, value: fn })
}

function setReducedMotionMatchMedia(reduced = false) {
  window.matchMedia = vi.fn((query: string) =>
    createControllableMql(query, reduced && query === "(prefers-reduced-motion: reduce)"),
  ) as unknown as typeof window.matchMedia
}

function installSystemMatchMedia(initialDark = false, reduced = false) {
  const colorMql = createControllableMql(THEME_SYSTEM_MEDIA_QUERY, initialDark)
  const reducedMql = createControllableMql("(prefers-reduced-motion: reduce)", reduced)
  const baseMatchMedia = vi.fn((query: string) =>
    query === THEME_SYSTEM_MEDIA_QUERY ? colorMql : reducedMql,
  ) as unknown as typeof window.matchMedia
  window.matchMedia = baseMatchMedia
  return { colorMql, reducedMql, baseMatchMedia }
}

function installVtMocks(
  onTransition: (cb: () => void) => ViewTransition = (cb) => {
    cb()
    return makeViewTransition()
  },
) {
  const animateMock = vi.fn()
  const startViewTransitionMock = vi.fn(onTransition)
  setStartViewTransition(startViewTransitionMock)
  Object.defineProperty(document.documentElement, "animate", { configurable: true, value: animateMock })
  return { animateMock, startViewTransitionMock }
}

function mockElementRect(el: HTMLElement, left: number, top: number, width: number, height: number) {
  return vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  })
}

function installRafHarness() {
  const rafCallbacks = new Map<number, FrameRequestCallback>()
  let nextRafId = 1
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    const id = nextRafId++
    rafCallbacks.set(id, cb)
    return id
  })
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    rafCallbacks.delete(id)
  })
  const flushNextRaf = () => {
    const entry = rafCallbacks.entries().next().value as [number, FrameRequestCallback] | undefined
    if (!entry) return
    rafCallbacks.delete(entry[0])
    entry[1](16)
  }
  const flushAllPendingRafs = () => {
    const pending = [...rafCallbacks.entries()]
    rafCallbacks.clear()
    for (const [, cb] of pending) cb(16)
  }
  return { rafCallbacks, flushNextRaf, flushAllPendingRafs }
}

function resetRoot() {
  document.documentElement.classList.remove("light", "dark")
  document.documentElement.removeAttribute(THEME_MODE_ATTR)
  document.documentElement.removeAttribute("data-tn-mode")
  document.documentElement.style.colorScheme = ""
  document.documentElement.style.backgroundColor = ""
  resetThemeRippleStateForTest()
}

function mockVisibilityState(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  })
}

let originalStartViewTransition: typeof document.startViewTransition
let originalAnimate: typeof document.documentElement.animate
let originalMatchMedia: typeof window.matchMedia
let originalVisibilityDescriptor: PropertyDescriptor | undefined

beforeEach(() => {
  originalStartViewTransition = document.startViewTransition
  originalAnimate = document.documentElement.animate
  originalMatchMedia = window.matchMedia
  originalVisibilityDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState")
  resetRoot()
  window.localStorage.clear()
  mockVisibilityState("visible")
})

afterEach(() => {
  setStartViewTransition(originalStartViewTransition)
  Object.defineProperty(document.documentElement, "animate", {
    configurable: true,
    value: originalAnimate,
  })
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: originalMatchMedia,
  })
  if (originalVisibilityDescriptor) {
    Object.defineProperty(document, "visibilityState", originalVisibilityDescriptor)
  } else {
    Reflect.deleteProperty(document, "visibilityState")
  }
  resetRoot()
  window.localStorage.clear()
  vi.restoreAllMocks()
})

describe("theme ripple core helper", () => {
  it("syncs <html> class, data-color-mode, data-tn-mode, colorScheme, inline bg, and guard inside startViewTransition callback", async () => {
    document.documentElement.classList.add("light")
    document.documentElement.setAttribute(THEME_MODE_ATTR, "light")
    document.documentElement.setAttribute("data-tn-mode", "light")
    document.documentElement.style.backgroundColor = "rgb(250, 246, 238)"

    let observedInCallback: Record<string, unknown> | null = null
    const { animateMock, startViewTransitionMock } = installVtMocks((cb) => {
      cb()
      observedInCallback = {
        hasDark: document.documentElement.classList.contains("dark"),
        hasLight: document.documentElement.classList.contains("light"),
        colorMode: document.documentElement.getAttribute(THEME_MODE_ATTR),
        tnMode: document.documentElement.getAttribute("data-tn-mode"),
        colorScheme: document.documentElement.style.colorScheme,
        inlineBg: document.documentElement.style.backgroundColor,
        switching: document.documentElement.getAttribute(THEME_SWITCHING_ATTR),
      }
      return makeViewTransition()
    })
    setReducedMotionMatchMedia(false)

    const apply = vi.fn()
    runThemeRippleTransition({
      nextMode: "dark",
      currentMode: "light",
      origin: { x: 120, y: 80 },
      apply,
    })

    expect(startViewTransitionMock).toHaveBeenCalledTimes(1)
    expect(apply).toHaveBeenCalledTimes(1)
    expect(observedInCallback).toEqual({
      hasDark: true,
      hasLight: false,
      colorMode: "dark",
      tnMode: "dark",
      colorScheme: "dark",
      inlineBg: "",
      switching: "true",
    })

    await Promise.resolve()
    const viewportWidth = Math.max(window.innerWidth, document.documentElement.clientWidth)
    const viewportHeight = Math.max(window.innerHeight, document.documentElement.clientHeight)
    const expectedR = Math.ceil(
      Math.hypot(
        Math.max(120, viewportWidth - 120),
        Math.max(80, viewportHeight - 80),
      ),
    ) + 1
    expect(animateMock).toHaveBeenCalledWith(
      {
        clipPath: [
          "circle(0px at 120px 80px)",
          `circle(${expectedR}px at 120px 80px)`,
        ],
      },
      {
        duration: 450,
        easing: "ease-in",
        fill: "both",
        pseudoElement: "::view-transition-new(root)",
      },
    )
  })

  it("skips ripple for no-op mode, hidden tab, reduced motion, and missing startViewTransition", () => {
    const startViewTransitionMock = vi.fn()
    setStartViewTransition(startViewTransitionMock)
    setReducedMotionMatchMedia(true)

    // 1. No-op (nextMode === currentMode)
    const noopApply = vi.fn()
    runThemeRippleTransition({ nextMode: "light", currentMode: "light", apply: noopApply })
    expect(noopApply).toHaveBeenCalledTimes(1)
    expect(startViewTransitionMock).not.toHaveBeenCalled()

    // 2. Reduced motion
    const reducedApply = vi.fn()
    runThemeRippleTransition({ nextMode: "dark", currentMode: "light", apply: reducedApply })
    expect(reducedApply).toHaveBeenCalledTimes(1)
    expect(startViewTransitionMock).not.toHaveBeenCalled()
    expect(document.documentElement.classList.contains("dark")).toBe(true)

    // 3. Hidden tab (reduced motion off)
    setReducedMotionMatchMedia(false)
    mockVisibilityState("hidden")
    const hiddenApply = vi.fn()
    runThemeRippleTransition({ nextMode: "light", currentMode: "dark", apply: hiddenApply })
    expect(hiddenApply).toHaveBeenCalledTimes(1)
    expect(startViewTransitionMock).not.toHaveBeenCalled()
    expect(document.documentElement.classList.contains("light")).toBe(true)

    // 4. Missing startViewTransition
    mockVisibilityState("visible")
    setStartViewTransition(undefined)
    const unsupportedApply = vi.fn()
    runThemeRippleTransition({ nextMode: "dark", currentMode: "light", apply: unsupportedApply })
    expect(unsupportedApply).toHaveBeenCalledTimes(1)
    expect(document.documentElement.classList.contains("dark")).toBe(true)

    // resolveEffectiveThemeMode checks
    expect(resolveEffectiveThemeMode("dark", false)).toBe("dark")
    expect(resolveEffectiveThemeMode("light", true)).toBe("light")
    expect(resolveEffectiveThemeMode("system", true)).toBe("dark")
    expect(resolveEffectiveThemeMode("system", false)).toBe("light")
  })

  it("resolves origin from visible server-rail-home, skips hidden/off-screen rails, falls back to brand-logo then (24, 24)", () => {
    const view = render(
      <div>
        <button type="button" data-slot="server-rail-home">Home</button>
        <button type="button" data-slot="brand-logo">Brand</button>
      </div>,
    )
    const railHome = view.container.querySelector<HTMLElement>('[data-slot="server-rail-home"]')!
    const brandLogo = view.container.querySelector<HTMLElement>('[data-slot="brand-logo"]')!

    mockElementRect(railHome, 12, 16, 40, 40)
    mockElementRect(brandLogo, 100, 40, 44, 44)

    // Visible server-rail-home takes priority
    expect(resolveThemeRippleOrigin()).toEqual({ x: 32, y: 36 })

    // visibility: hidden on rail falls back to visible brand-logo
    railHome.style.visibility = "hidden"
    expect(resolveThemeRippleOrigin()).toEqual({ x: 122, y: 62 })

    // Off-screen rail also falls back to visible brand-logo
    railHome.style.visibility = "visible"
    mockElementRect(railHome, 12, window.innerHeight + 200, 40, 40)
    expect(resolveThemeRippleOrigin()).toEqual({ x: 122, y: 62 })

    // Hidden brand-logo falls back to top-left (24, 24)
    brandLogo.setAttribute("aria-hidden", "true")
    expect(resolveThemeRippleOrigin()).toEqual({ x: 24, y: 24 })
    view.unmount()
  })

  it("cancels an in-flight transition cleanly when a rapid second switch fires", async () => {
    let resolveFirstReady!: () => void
    const firstSkip = vi.fn()
    const secondSkip = vi.fn()
    let callCount = 0

    setReducedMotionMatchMedia(false)
    const { animateMock } = installVtMocks((cb) => {
      callCount += 1
      cb()
      if (callCount === 1) {
        return makeViewTransition({
          ready: new Promise<void>((resolve) => { resolveFirstReady = resolve }),
          skipTransition: firstSkip,
        })
      }
      return makeViewTransition({ skipTransition: secondSkip })
    })

    runThemeRippleTransition({ nextMode: "dark", currentMode: "light", origin: { x: 10, y: 10 }, apply: vi.fn() })
    runThemeRippleTransition({ nextMode: "light", currentMode: "dark", origin: { x: 50, y: 60 }, apply: vi.fn() })

    expect(firstSkip).toHaveBeenCalledTimes(1)
    expect(secondSkip).not.toHaveBeenCalled()

    resolveFirstReady()
    await Promise.resolve()
    await Promise.resolve()
    // Only the latest (second) transition animates at (50, 60)
    expect(animateMock).toHaveBeenCalledTimes(1)
    expect(animateMock.mock.calls[0]?.[0]?.clipPath?.[0]).toBe("circle(0px at 50px 60px)")
  })

  it("holds data-theme-switching across multiple rAFs while transition.finished is pending and clears on resolve, reject, or sync throw", async () => {
    const { rafCallbacks, flushAllPendingRafs } = installRafHarness()
    setReducedMotionMatchMedia(false)

    // 1. Pre-existing pending double-rAF is cancelled by VT hold; guard stays true across 2+ rAFs and clears on resolve
    let resolveFinished!: () => void
    installVtMocks((cb) => {
      cb()
      return makeViewTransition({
        finished: new Promise<void>((resolve) => { resolveFinished = resolve }),
      })
    })

    triggerThemeSwitchTransitionGuard()
    expect(rafCallbacks.size).toBe(1)

    runThemeRippleTransition({ nextMode: "dark", currentMode: "light", apply: vi.fn() })
    expect(rafCallbacks.size).toBe(0)
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

    // Flush several frames while transition.finished is still pending
    flushAllPendingRafs()
    flushAllPendingRafs()
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

    resolveFinished()
    await vi.waitFor(() => {
      expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)
    })

    // 2. Clears cleanly when transition.finished rejects (e.g. skipped transition)
    let rejectFinished!: (reason?: unknown) => void
    setStartViewTransition(vi.fn((cb: () => void) => {
      cb()
      return makeViewTransition({
        finished: new Promise<void>((_resolve, reject) => { rejectFinished = reject }),
      })
    }))

    runThemeRippleTransition({ nextMode: "light", currentMode: "dark", apply: vi.fn() })
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
    rejectFinished(new DOMException("Transition skipped", "AbortError"))
    await vi.waitFor(() => {
      expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)
    })

    // 3. Clears cleanly when startViewTransition throws synchronously after running callback
    setStartViewTransition(vi.fn((cb: () => void) => {
      cb()
      throw new Error("startViewTransition post-callback failure")
    }))
    expect(() =>
      runThemeRippleTransition({ nextMode: "dark", currentMode: "light", apply: vi.fn() }),
    ).toThrow("startViewTransition post-callback failure")
    expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)

    // 4. Clears cleanly when startViewTransition throws synchronously before running callback
    setStartViewTransition(vi.fn(() => {
      throw new Error("startViewTransition pre-callback failure")
    }))
    expect(() =>
      runThemeRippleTransition({ nextMode: "light", currentMode: "dark", apply: vi.fn() }),
    ).toThrow("startViewTransition pre-callback failure")
    expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)
  })

  it("keeps VT #2 guard intact when interrupted VT #1 finishes or rejects, and clears once VT #2 finishes", async () => {
    let resolveFirstFinished!: () => void
    let rejectFirstFinished!: (reason?: unknown) => void
    let resolveSecondFinished!: () => void
    const firstSkip = vi.fn()
    const secondSkip = vi.fn()
    let callCount = 0

    setReducedMotionMatchMedia(false)
    installVtMocks((cb) => {
      callCount += 1
      cb()
      if (callCount === 1) {
        return makeViewTransition({
          finished: new Promise<void>((resolve, reject) => {
            resolveFirstFinished = resolve
            rejectFirstFinished = reject
          }),
          skipTransition: firstSkip,
        })
      }
      return makeViewTransition({
        finished: new Promise<void>((resolve) => { resolveSecondFinished = resolve }),
        skipTransition: secondSkip,
      })
    })

    runThemeRippleTransition({ nextMode: "dark", currentMode: "light", apply: vi.fn() })
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

    // Rapid interrupt: VT #2 bumps seq and skips VT #1
    runThemeRippleTransition({ nextMode: "light", currentMode: "dark", apply: vi.fn() })
    expect(firstSkip).toHaveBeenCalledTimes(1)
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

    // Stale VT #1 resolve cannot strip VT #2's guard
    resolveFirstFinished()
    await Promise.resolve()
    await Promise.resolve()
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

    // VT #2 finishes -> guard clears cleanly
    resolveSecondFinished()
    await vi.waitFor(() => {
      expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)
    })

    // Repeat with stale VT #1 rejection (common when skipTransition rejects finished)
    callCount = 0
    firstSkip.mockClear()
    runThemeRippleTransition({ nextMode: "dark", currentMode: "light", apply: vi.fn() })
    runThemeRippleTransition({ nextMode: "light", currentMode: "dark", apply: vi.fn() })
    expect(firstSkip).toHaveBeenCalledTimes(1)
    rejectFirstFinished(new DOMException("Skipped", "AbortError"))
    await Promise.resolve()
    await Promise.resolve()
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

    resolveSecondFinished()
    await vi.waitFor(() => {
      expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)
    })

    // Interrupting an active VT when VT #2 startViewTransition throws sync does not leak VT #1's guard
    callCount = 0
    setStartViewTransition(vi.fn((cb: () => void) => {
      callCount += 1
      if (callCount === 1) {
        cb()
        return makeViewTransition({
          finished: new Promise<void>(() => {}),
          skipTransition: firstSkip,
        })
      }
      throw new Error("VT #2 sync throw")
    }))
    runThemeRippleTransition({ nextMode: "dark", currentMode: "light", apply: vi.fn() })
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
    expect(() =>
      runThemeRippleTransition({ nextMode: "light", currentMode: "dark", apply: vi.fn() }),
    ).toThrow("VT #2 sync throw")
    expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)
  })

  it("hands off cleanly from an active VT to non-VT fallback double-rAF and ignores stale VT settle", async () => {
    const { rafCallbacks, flushNextRaf } = installRafHarness()
    let resolveFirstFinished!: () => void
    const firstSkip = vi.fn()
    setReducedMotionMatchMedia(false)
    installVtMocks((cb) => {
      cb()
      return makeViewTransition({
        finished: new Promise<void>((resolve) => { resolveFirstFinished = resolve }),
        skipTransition: firstSkip,
      })
    })

    // Start VT #1
    runThemeRippleTransition({ nextMode: "dark", currentMode: "light", apply: vi.fn() })
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

    // Tab becomes hidden while VT #1 is active -> non-VT fallback skips VT #1 and starts double-rAF
    mockVisibilityState("hidden")
    const fallbackApply = vi.fn()
    runThemeRippleTransition({ nextMode: "light", currentMode: "dark", apply: fallbackApply })
    expect(firstSkip).toHaveBeenCalledTimes(1)
    expect(fallbackApply).toHaveBeenCalledTimes(1)
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
    expect(rafCallbacks.size).toBe(1)

    // Stale VT #1 finish cannot clear fallback double-rAF guard
    resolveFirstFinished()
    await Promise.resolve()
    await Promise.resolve()
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

    // First rAF keeps guard; second rAF clears it cleanly
    flushNextRaf()
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
    flushNextRaf()
    expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)
  })

  it("prevents competing double-rAF style switches from stripping an active VT hold and preserves double-rAF on non-VT fallback", async () => {
    const { flushNextRaf } = installRafHarness()
    let resolveFinished!: () => void
    setReducedMotionMatchMedia(false)
    installVtMocks((cb) => {
      cb()
      return makeViewTransition({
        finished: new Promise<void>((resolve) => { resolveFinished = resolve }),
      })
    })

    // Case A: Style/palette double-rAF completes mid-VT -> must NOT strip VT guard
    runThemeRippleTransition({ nextMode: "dark", currentMode: "light", apply: vi.fn() })
    triggerThemeSwitchTransitionGuard()
    flushNextRaf()
    flushNextRaf()
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

    resolveFinished()
    await vi.waitFor(() => {
      expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)
    })

    // Case B: VT finishes while a concurrent style/palette double-rAF is still pending -> waits for double-rAF
    runThemeRippleTransition({ nextMode: "light", currentMode: "dark", apply: vi.fn() })
    triggerThemeSwitchTransitionGuard()
    resolveFinished()
    await Promise.resolve()
    await Promise.resolve()
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
    flushNextRaf()
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
    flushNextRaf()
    expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)

    // Case C: Non-VT fallback (reduced motion) keeps double-rAF guard lifetime
    setReducedMotionMatchMedia(true)
    runThemeRippleTransition({ nextMode: "dark", currentMode: "light", apply: vi.fn() })
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
    flushNextRaf()
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
    flushNextRaf()
    expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)
  })

  it("flushes --app-edge-fade-color and theme-color atomically inside startViewTransition and fallback", async () => {
    const { AppEdgeFade } = await import("@/components/ui/app-edge-fade")
    history.replaceState(null, "", "/c")
    document.documentElement.classList.add("light")
    document.body.style.setProperty("--app-edge-fade-color", "rgb(250, 246, 238)")
    const meta = document.createElement("meta")
    meta.name = "theme-color"
    meta.content = "rgb(250, 246, 238)"
    document.head.appendChild(meta)

    const view = render(
      <div data-slot="community-shell-root">
        <div data-slot="community-frame-paint" style={{ backgroundColor: "rgb(250, 246, 238)" }} />
        <AppEdgeFade />
      </div>,
    )
    const framePaint = view.container.querySelector<HTMLElement>('[data-slot="community-frame-paint"]')!
    const topEdge = view.container.querySelector<HTMLElement>('[data-app-edge="top"]')!
    expect(topEdge.style.getPropertyValue("--app-edge-fade-color")).toBe("rgb(250, 246, 238)")

    let capturedInVt: Record<string, string> | null = null
    setReducedMotionMatchMedia(false)
    installVtMocks((cb) => {
      cb()
      capturedInVt = {
        bodyEdge: document.body.style.getPropertyValue("--app-edge-fade-color"),
        topEdge: topEdge.style.getPropertyValue("--app-edge-fade-color"),
        meta: meta.content,
      }
      return makeViewTransition()
    })

    act(() => {
      runThemeRippleTransition({
        nextMode: "dark",
        currentMode: "light",
        apply: () => {
          framePaint.style.backgroundColor = "rgb(13, 13, 13)"
        },
      })
    })

    expect(capturedInVt).toEqual({
      bodyEdge: "rgb(13, 13, 13)",
      topEdge: "rgb(13, 13, 13)",
      meta: "rgb(13, 13, 13)",
    })

    // Non-VT reduced-motion fallback also updates edge-fade synchronously.
    setReducedMotionMatchMedia(true)
    act(() => {
      runThemeRippleTransition({
        nextMode: "light",
        currentMode: "dark",
        apply: () => {
          framePaint.style.backgroundColor = "rgb(250, 246, 238)"
        },
      })
    })
    expect(document.body.style.getPropertyValue("--app-edge-fade-color")).toBe("rgb(250, 246, 238)")
    expect(topEdge.style.getPropertyValue("--app-edge-fade-color")).toBe("rgb(250, 246, 238)")
    expect(meta.content).toBe("rgb(250, 246, 238)")

    view.unmount()
    meta.remove()
    document.body.style.removeProperty("--app-edge-fade-color")
    history.replaceState(null, "", "/")
  })

  it("cancels a pending async ViewTransition when a rapid reversal hits nextMode === currentMode", () => {
    document.documentElement.classList.add("light")
    const queued: (() => void)[] = []
    const skipTransition = vi.fn()
    setReducedMotionMatchMedia(false)
    installVtMocks((cb) => {
      queued.push(cb)
      return makeViewTransition({
        finished: new Promise<void>(() => {}),
        skipTransition,
      })
    })

    const darkApply = vi.fn()
    const lightApply = vi.fn()
    runThemeRippleTransition({ nextMode: "dark", currentMode: "light", apply: darkApply })
    // Rapid reversal back to light before queuedCb fires:
    runThemeRippleTransition({ nextMode: "light", currentMode: "light", apply: lightApply })

    expect(skipTransition).toHaveBeenCalledTimes(1)
    expect(lightApply).toHaveBeenCalledTimes(1)

    // When the stale queued callback eventually invokes, it must be a complete no-op.
    expect(queued).toHaveLength(1)
    queued[0]!()
    expect(darkApply).not.toHaveBeenCalled()
    expect(document.documentElement.classList.contains("light")).toBe(true)
    expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)
  })

  it("emits theme.switch WAE telemetry across ViewTransition, fallback, error, and supersede", async () => {
    const { captureAnalyticsBeaconEvents } = await import("@/test/analytics-test-helpers")
    const analytics = captureAnalyticsBeaconEvents()
    try {
      // Fallback (reduced motion) path emits theme.switch after paint
      setReducedMotionMatchMedia(true)
      document.documentElement.classList.add("light")
      runThemeRippleTransition({ nextMode: "dark", currentMode: "light", apply: vi.fn() })
      await new Promise((resolve) => setTimeout(resolve, 30))
      let events = (await analytics.flushAndRead()).filter((e) => e.name === "theme.switch")
      expect(events).toEqual([expect.objectContaining({
        kind: "operation",
        name: "theme.switch",
        surface: "appearance",
        target: "dark",
        outcome: "ok",
      })])

      // ViewTransition path emits on transition.finished and cancels superseded transitions
      setReducedMotionMatchMedia(false)
      let finishFirst!: () => void
      let finishSecond!: () => void
      let call = 0
      installVtMocks((cb) => {
        call += 1
        cb()
        if (call === 1) {
          return makeViewTransition({
            finished: new Promise<void>((resolve) => { finishFirst = resolve }),
          })
        }
        return makeViewTransition({
          finished: new Promise<void>((resolve) => { finishSecond = resolve }),
        })
      })
      runThemeRippleTransition({ nextMode: "light", currentMode: "dark", apply: vi.fn() })
      runThemeRippleTransition({ nextMode: "dark", currentMode: "light", apply: vi.fn() })
      finishFirst()
      finishSecond()
      await new Promise((resolve) => setTimeout(resolve, 10))
      events = (await analytics.flushAndRead()).filter((e) => e.name === "theme.switch")
      expect(events).toEqual([expect.objectContaining({
        kind: "operation",
        name: "theme.switch",
        surface: "appearance",
        target: "dark",
        outcome: "ok",
      })])

      // Throwing startViewTransition records error outcome
      installVtMocks(() => { throw new Error("vt boom") })
      expect(() =>
        runThemeRippleTransition({ nextMode: "light", currentMode: "dark", apply: vi.fn() }),
      ).toThrow("vt boom")
      events = (await analytics.flushAndRead()).filter((e) => e.name === "theme.switch")
      expect(events).toEqual([expect.objectContaining({
        kind: "operation",
        name: "theme.switch",
        surface: "appearance",
        target: "light",
        outcome: "error",
      })])
    } finally {
      analytics.restore()
    }
  })
})

describe("ThemeToggle, Logo, and ThemeProvider OS auto-switch integration", () => {
  it("runs click-origin and keyboard-center ripple on ThemeToggle and BrandLogo", async () => {
    await preloadThemeRipple()
    installSystemMatchMedia(false, false)
    const { animateMock, startViewTransitionMock } = installVtMocks()

    const view = render(
      <ThemeProvider attribute={["class", THEME_MODE_ATTR, "data-tn-mode"]} defaultTheme="light" enableSystem>
        <TooltipProvider>
          <ThemeToggle />
          <Logo iconOnly />
        </TooltipProvider>
      </ThemeProvider>,
    )

    // 1. ThemeToggle pointer click -> dark
    const toggleBtn = screen.getByRole("button", { name: "Switch to dark theme" })
    fireEvent.click(toggleBtn, { clientX: 300, clientY: 120 })
    expect(startViewTransitionMock).toHaveBeenCalledTimes(1)
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    await Promise.resolve()
    expect(animateMock.mock.calls[0]?.[0]?.clipPath?.[0]).toBe("circle(0px at 300px 120px)")

    // 2. BrandLogo keyboard activation (clientX=0, clientY=0) -> light from button center
    const logoBtn = view.container.querySelector<HTMLButtonElement>('[data-slot="brand-logo"]')!
    expect(logoBtn).toBeTruthy()
    mockElementRect(logoBtn, 40, 50, 44, 44)
    animateMock.mockClear()
    startViewTransitionMock.mockClear()
    fireEvent.click(logoBtn, { clientX: 0, clientY: 0 })
    expect(startViewTransitionMock).toHaveBeenCalledTimes(1)
    expect(document.documentElement.classList.contains("light")).toBe(true)
    expect(document.documentElement.getAttribute("data-tn-mode")).toBe("light")
    await Promise.resolve()
    expect(animateMock.mock.calls[0]?.[0]?.clipPath?.[0]).toBe("circle(0px at 62px 72px)")

    view.unmount()
  })

  it("defers next-themes matchMedia mutation into startViewTransition on OS change, supports addEventListener, and restores window.matchMedia on unmount", async () => {
    await preloadThemeRipple()
    const { colorMql, baseMatchMedia } = installSystemMatchMedia(false, false)
    let deferredCallback: (() => void) | null = null
    const { animateMock, startViewTransitionMock } = installVtMocks((cb) => {
      deferredCallback = cb
      return makeViewTransition()
    })

    function ThemeInspector() {
      const { theme, resolvedTheme, setTheme } = useTheme()
      return (
        <div>
          <button type="button" data-slot="server-rail-home">Home</button>
          <span data-testid="theme-state">{`${theme}:${resolvedTheme}`}</span>
          <button type="button" onClick={() => setTheme("light")}>ForceLight</button>
        </div>
      )
    }

    const view = render(
      <StrictMode>
        <ThemeProvider attribute={["class", THEME_MODE_ATTR, "data-tn-mode"]} defaultTheme="system" enableSystem>
          <ThemeInspector />
        </ThemeProvider>
      </StrictMode>,
    )

    const railHome = view.container.querySelector<HTMLElement>('[data-slot="server-rail-home"]')!
    mockElementRect(railHome, 12, 12, 40, 40)

    // Initial mount must NOT trigger a view transition
    expect(startViewTransitionMock).not.toHaveBeenCalled()
    expect(document.documentElement.classList.contains("light")).toBe(true)
    expect(screen.getByTestId("theme-state")).toHaveTextContent("system:light")

    // OS switches Light -> Dark
    act(() => {
      colorMql.fireChange(true)
    })

    // CRITICAL RACE PROOF: startViewTransition is scheduled, and <html> is STILL "light" before callback runs!
    expect(startViewTransitionMock).toHaveBeenCalledTimes(1)
    expect(document.documentElement.classList.contains("light")).toBe(true)
    expect(document.documentElement.classList.contains("dark")).toBe(false)
    expect(document.documentElement.getAttribute("data-tn-mode")).toBe("light")

    // Now Chromium finishes old snapshot capture and invokes the update callback
    act(() => {
      deferredCallback?.()
    })
    expect(document.documentElement.classList.contains("dark")).toBe(true)
    expect(document.documentElement.getAttribute(THEME_MODE_ATTR)).toBe("dark")
    expect(document.documentElement.getAttribute("data-tn-mode")).toBe("dark")
    expect(document.documentElement.style.colorScheme).toBe("dark")
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
    expect(screen.getByTestId("theme-state")).toHaveTextContent("system:dark")

    await Promise.resolve()
    expect(animateMock.mock.calls[0]?.[0]?.clipPath?.[0]).toBe("circle(0px at 32px 32px)")

    // Also verify wrapped addEventListener("change") / removeEventListener("change") cleanup
    const extraMql = window.matchMedia(THEME_SYSTEM_MEDIA_QUERY)
    const extraListener = vi.fn()
    const beforeExtraCount = colorMql.eventListeners.size
    extraMql.addEventListener("change", extraListener)
    expect(colorMql.eventListeners.size).toBe(beforeExtraCount + 1)
    extraMql.removeEventListener("change", extraListener)
    expect(colorMql.eventListeners.size).toBe(beforeExtraCount)

    // Explicit "light" theme must NOT start a view transition on OS change
    startViewTransitionMock.mockClear()
    fireEvent.click(screen.getByRole("button", { name: "ForceLight" }))
    syncRootThemeMode("light")
    act(() => {
      colorMql.fireChange(false)
      colorMql.fireChange(true)
    })
    expect(startViewTransitionMock).not.toHaveBeenCalled()

    // Unmount cleans up all next-themes listeners and restores window.matchMedia
    view.unmount()
    expect(colorMql.legacyListeners.size).toBe(0)
    expect(colorMql.eventListeners.size).toBe(0)
    expect(window.matchMedia).toBe(baseMatchMedia)
  })

  it("snapshots keyboard currentTarget center synchronously before async theme-ripple chunk load", async () => {
    vi.resetModules()
    const { animateMock } = installVtMocks()
    setReducedMotionMatchMedia(false)
    document.documentElement.classList.add("light")

    try {
      const { toggleThemeRipple } = await import("@/hooks/use-reduced-motion")
      const setTheme = vi.fn()
      const button = document.createElement("button")
      mockElementRect(button, 80, 120, 40, 20)

      const syntheticEvent = {
        clientX: 0,
        clientY: 0,
        currentTarget: button as HTMLButtonElement | null,
      }

      toggleThemeRipple("light", setTheme, syntheticEvent as unknown as MouseEvent<HTMLButtonElement>)
      // Simulate React nulling currentTarget immediately after synchronous event dispatch
      syntheticEvent.currentTarget = null

      await vi.waitFor(() => {
        expect(animateMock).toHaveBeenCalledTimes(1)
      })
      expect(animateMock.mock.calls[0]?.[0]?.clipPath?.[0]).toBe("circle(0px at 100px 130px)")
      expect(setTheme).toHaveBeenCalledWith("dark")
    } finally {
      vi.resetModules()
    }
  })

  it("coalesces superseded dispatchRipple calls while theme-ripple chunk is loading and falls back to apply() on load failure", async () => {
    type RippleChunkModule = {
      default: (dark: boolean, apply: () => void, origin?: unknown) => void
    }
    let resolveChunk!: (mod: RippleChunkModule) => void
    const chunkPromise = new Promise<RippleChunkModule>((resolve) => {
      resolveChunk = resolve
    })
    const runnerSpy = vi.fn((_dark: boolean, apply: () => void) => {
      apply()
    })

    // 1. Coalescing: rapid dark -> light while chunk import is pending executes only the latest intent once
    vi.resetModules()
    vi.doMock("@/lib/theme/theme-ripple", () => chunkPromise)
    try {
      const { toggleThemeRipple } = await import("@/hooks/use-reduced-motion")
      const setTheme = vi.fn()
      const fakeEvent = { clientX: 12, clientY: 24, currentTarget: null } as unknown as MouseEvent<HTMLButtonElement>

      toggleThemeRipple("light", setTheme, fakeEvent) // intent 1: dark (superseded)
      toggleThemeRipple("dark", setTheme, fakeEvent) // intent 2: light (winner)
      expect(runnerSpy).not.toHaveBeenCalled()
      expect(setTheme).not.toHaveBeenCalled()

      resolveChunk({ default: runnerSpy })
      await vi.waitFor(() => {
        expect(runnerSpy).toHaveBeenCalledTimes(1)
      })
      expect(runnerSpy).toHaveBeenCalledWith(false, expect.any(Function), { x: 12, y: 24 })
      expect(setTheme).toHaveBeenCalledTimes(1)
      expect(setTheme).toHaveBeenCalledWith("light")
    } finally {
      vi.doUnmock("@/lib/theme/theme-ripple")
      vi.resetModules()
    }

    // 2. Synchronous fast-path call landing right after preload settles cancels stale queued intent
    let resolveRaceChunk!: (mod: RippleChunkModule) => void
    const raceChunkPromise = new Promise<RippleChunkModule>((resolve) => {
      resolveRaceChunk = resolve
    })
    const raceRunnerSpy = vi.fn((_dark: boolean, apply: () => void) => {
      apply()
    })
    vi.doMock("@/lib/theme/theme-ripple", () => raceChunkPromise)
    try {
      const { preloadThemeRipple: freshPreload, toggleThemeRipple } = await import("@/hooks/use-reduced-motion")
      const setTheme = vi.fn()
      const staleEvent = { clientX: 1, clientY: 2, currentTarget: null } as unknown as MouseEvent<HTMLButtonElement>
      const freshEvent = { clientX: 30, clientY: 40, currentTarget: null } as unknown as MouseEvent<HTMLButtonElement>

      const preload = freshPreload()
      const fastPathDone = preload.then(() => {
        toggleThemeRipple("dark", setTheme, freshEvent)
      })
      toggleThemeRipple("light", setTheme, staleEvent) // queued behind preload

      resolveRaceChunk({ default: raceRunnerSpy })
      await fastPathDone
      await Promise.resolve()
      await Promise.resolve()

      expect(raceRunnerSpy).toHaveBeenCalledTimes(1)
      expect(raceRunnerSpy).toHaveBeenCalledWith(false, expect.any(Function), { x: 30, y: 40 })
      expect(setTheme).toHaveBeenCalledTimes(1)
      expect(setTheme).toHaveBeenCalledWith("light")
    } finally {
      vi.doUnmock("@/lib/theme/theme-ripple")
      vi.resetModules()
    }

    // 3. Load failure: preserves error-fallback apply() for latest coalesced intent
    vi.doMock("@/lib/theme/theme-ripple", () => Promise.reject(new Error("chunk load failed")))
    try {
      const { toggleThemeRipple } = await import("@/hooks/use-reduced-motion")
      const setTheme = vi.fn()
      const fakeEvent = { clientX: 10, clientY: 20, currentTarget: null } as unknown as MouseEvent<HTMLButtonElement>

      toggleThemeRipple("light", setTheme, fakeEvent) // superseded
      toggleThemeRipple("dark", setTheme, fakeEvent) // winner

      await vi.waitFor(() => {
        expect(setTheme).toHaveBeenCalledTimes(1)
      })
      expect(setTheme).toHaveBeenCalledWith("light")
    } finally {
      vi.doUnmock("@/lib/theme/theme-ripple")
      vi.resetModules()
    }
  })

  it("preloads theme-ripple on BrandLogo pointer enter and focus", async () => {
    const colorMql = createControllableMql(THEME_SYSTEM_MEDIA_QUERY, false)
    window.matchMedia = vi.fn(() => colorMql) as unknown as typeof window.matchMedia

    const view = render(
      <ThemeProvider attribute={["class", THEME_MODE_ATTR, "data-tn-mode"]} defaultTheme="light" enableSystem>
        <Logo iconOnly />
      </ThemeProvider>,
    )

    const logoBtn = view.container.querySelector<HTMLButtonElement>('[data-slot="brand-logo"]')!
    expect(logoBtn).toBeTruthy()
    fireEvent.pointerEnter(logoBtn)
    fireEvent.focus(logoBtn)
    await expect(preloadThemeRipple()).resolves.toBeTypeOf("function")
    view.unmount()
  })

  it("wraps a singleton MediaQueryList at most once across repeated window.matchMedia calls", async () => {
    await preloadThemeRipple()
    const { colorMql: singletonColorMql } = installSystemMatchMedia(false, false)
    const { startViewTransitionMock } = installVtMocks()

    const view = render(
      <ThemeProvider attribute={["class", THEME_MODE_ATTR, "data-tn-mode"]} defaultTheme="system" enableSystem>
        <div />
      </ThemeProvider>,
    )

    // Repeated calls returning the exact same singleton MQL must not nest wrappers
    const firstRead = window.matchMedia(THEME_SYSTEM_MEDIA_QUERY)
    const wrappedAddEventListener = firstRead.addEventListener
    const wrappedRemoveEventListener = firstRead.removeEventListener
    const secondRead = window.matchMedia(THEME_SYSTEM_MEDIA_QUERY)
    const thirdRead = window.matchMedia(THEME_SYSTEM_MEDIA_QUERY)
    expect(firstRead).toBe(singletonColorMql)
    expect(secondRead).toBe(singletonColorMql)
    expect(thirdRead).toBe(singletonColorMql)
    expect(secondRead.addEventListener).toBe(wrappedAddEventListener)
    expect(thirdRead.addEventListener).toBe(wrappedAddEventListener)
    expect(secondRead.removeEventListener).toBe(wrappedRemoveEventListener)
    expect(thirdRead.removeEventListener).toBe(wrappedRemoveEventListener)

    const listener = vi.fn()
    thirdRead.addEventListener("change", listener)

    act(() => {
      singletonColorMql.fireChange(true)
    })

    // Listener fired once (not nested-wrapped) and transition triggered once (no-op on second listener since root is already dark)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(startViewTransitionMock).toHaveBeenCalledTimes(1)

    thirdRead.removeEventListener("change", listener)
    view.unmount()
  })

  it("resets pendingRipple after a transient chunk import rejection, falls back to setTheme, and retries cleanly", async () => {
    vi.resetModules()
    let importAttempts = 0
    const runSpy = vi.fn((_dark: boolean, apply: () => void) => apply())

    vi.doMock("@/lib/theme/theme-ripple", () => {
      importAttempts += 1
      if (importAttempts === 1) {
        throw new Error("Simulated transient chunk load error")
      }
      return {
        default: runSpy,
      }
    })

    try {
      const { toggleThemeRipple, preloadThemeRipple: freshPreload } = await import("@/hooks/use-reduced-motion")
      const setTheme = vi.fn()
      const fakeEvent = {
        clientX: 40,
        clientY: 60,
        currentTarget: document.createElement("button"),
      } as unknown as MouseEvent<HTMLButtonElement>

      // First attempt fails chunk load -> falls back directly to setTheme("dark") and clears pendingRipple
      toggleThemeRipple("light", setTheme, fakeEvent)
      await vi.waitFor(() => {
        expect(setTheme).toHaveBeenCalledWith("dark")
      })
      expect(importAttempts).toBe(1)
      expect(runSpy).not.toHaveBeenCalled()

      // Second attempt retries cleanly and runs runThemeRipple
      setTheme.mockClear()
      toggleThemeRipple("dark", setTheme, fakeEvent)
      await vi.waitFor(() => {
        expect(runSpy).toHaveBeenCalledTimes(1)
      })
      expect(importAttempts).toBe(2)
      expect(setTheme).toHaveBeenCalledWith("light")
      await expect(freshPreload()).resolves.toBe(runSpy)
    } finally {
      vi.doUnmock("@/lib/theme/theme-ripple")
      vi.resetModules()
    }
  })

  it("activates OS auto-switch ripple cleanly when switching from explicit light to system after mount", async () => {
    await preloadThemeRipple()
    const { colorMql, baseMatchMedia } = installSystemMatchMedia(false, false)
    let deferredCallback: (() => void) | null = null
    const { startViewTransitionMock } = installVtMocks((cb) => {
      deferredCallback = cb
      return makeViewTransition()
    })

    function Switcher() {
      const { theme, setTheme } = useTheme()
      return (
        <div>
          <span data-testid="mode">{theme}</span>
          <button type="button" onClick={() => setTheme("system")}>UseSystem</button>
        </div>
      )
    }

    const view = render(
      <ThemeProvider attribute={["class", THEME_MODE_ATTR, "data-tn-mode"]} defaultTheme="light" enableSystem>
        <Switcher />
      </ThemeProvider>,
    )

    // Mounted on explicit "light" -> window.matchMedia is not even patched yet
    expect(window.matchMedia).toBe(baseMatchMedia)

    // Switch to "system" -> child effect patches matchMedia strictly before NextThemesProvider re-subscribes
    fireEvent.click(screen.getByRole("button", { name: "UseSystem" }))
    expect(screen.getByTestId("mode")).toHaveTextContent("system")
    expect(window.matchMedia).not.toBe(baseMatchMedia)

    act(() => {
      colorMql.fireChange(true)
    })
    expect(startViewTransitionMock).toHaveBeenCalledTimes(1)
    expect(document.documentElement.classList.contains("light")).toBe(true)
    act(() => {
      deferredCallback?.()
    })
    expect(document.documentElement.classList.contains("dark")).toBe(true)

    view.unmount()
    expect(window.matchMedia).toBe(baseMatchMedia)
  })
})
