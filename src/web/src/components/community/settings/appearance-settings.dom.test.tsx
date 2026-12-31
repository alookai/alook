import appearanceStylesCss from "./appearance-settings.module.css?raw"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { fireEvent, render, screen, within } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import {
  PERSONAL_APPEARANCE_STORAGE_KEY,
  THEME_SWITCHING_ATTR,
  readPersonalAppearance,
  resetPersonalAppearanceCacheForTest,
} from "@/lib/theme/personal-appearance"
import { THEME_MODE_ATTR } from "@/lib/theme/registry-core"
import { resetThemeRippleStateForTest } from "@/lib/theme/theme-ripple"
import { TEXT_SCALE_ATTR, TEXT_SCALE_STORAGE_KEY } from "@/lib/theme/text-scale"
import { AppearanceSettings } from "./appearance-settings"

const state = vi.hoisted(() => ({
  theme: "system" as string | undefined,
  resolvedTheme: undefined as string | undefined,
  setTheme: vi.fn(),
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({
    theme: state.theme,
    resolvedTheme: state.resolvedTheme,
    setTheme: state.setTheme,
  }),
}))

function resetRootThemeState() {
  document.documentElement.classList.remove("light", "dark")
  document.documentElement.removeAttribute(THEME_MODE_ATTR)
  document.documentElement.removeAttribute("data-tn-mode")
  document.documentElement.style.colorScheme = ""
  document.documentElement.style.backgroundColor = ""
  document.documentElement.removeAttribute(TEXT_SCALE_ATTR)
  document.documentElement.removeAttribute(THEME_SWITCHING_ATTR)
  resetThemeRippleStateForTest()
}

beforeEach(() => {
  state.theme = "system"
  state.resolvedTheme = undefined
  state.setTheme.mockReset()
  resetRootThemeState()
  window.localStorage.removeItem(TEXT_SCALE_STORAGE_KEY)
  window.localStorage.removeItem(PERSONAL_APPEARANCE_STORAGE_KEY)
  resetPersonalAppearanceCacheForTest()
})

afterEach(() => {
  vi.restoreAllMocks()
  resetRootThemeState()
  window.localStorage.removeItem(TEXT_SCALE_STORAGE_KEY)
  window.localStorage.removeItem(PERSONAL_APPEARANCE_STORAGE_KEY)
  resetPersonalAppearanceCacheForTest()
})

it("renders Theme -> Palette -> Settings Form using shared ThemePackSwatch and UI Tabs without server-only packs", () => {
  const view = render(<AppearanceSettings />)
  expect(screen.queryByRole("button", { name: "Festive Lights" })).not.toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "AI Builders" })).not.toBeInTheDocument()

  const themeGroup = screen.getByRole("group", { name: "Theme" })
  const modeButtons = within(themeGroup).getAllByRole("button")
  expect(modeButtons).toHaveLength(3)
  expect(modeButtons.map((btn) => btn.textContent?.trim())).toEqual(["System", "Light", "Dark"])
  expect(screen.getByRole("button", { name: "System" })).toHaveAttribute("aria-pressed", "true")

  fireEvent.click(screen.getByRole("button", { name: "Dark" }))
  expect(state.setTheme).toHaveBeenCalledExactlyOnceWith("dark")
  expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
  state.theme = "dark"
  view.rerender(<AppearanceSettings />)
  expect(screen.getByRole("button", { name: "Dark" })).toHaveAttribute("aria-pressed", "true")

  const paletteGroup = screen.getByRole("radiogroup", { name: "Color palette" })
  expect(within(paletteGroup).getAllByRole("radio")).toHaveLength(6)
  expect(within(paletteGroup).queryByText("AL-01")).not.toBeInTheDocument()
  const terracottaRadio = screen.getByTestId(tid.appearancePresetOption("terracotta"))
  fireEvent.click(terracottaRadio)
  expect(terracottaRadio).toHaveAttribute("aria-checked", "true")
  expect(readPersonalAppearance().preset).toBe("terracotta")

  expect(screen.queryByRole("tablist", { name: "Server themes" })).not.toBeInTheDocument()
  expect(screen.queryByRole("switch", { name: "Hide intermediate replies" })).not.toBeInTheDocument()
  expect(view.container.querySelectorAll('[data-slot="separator"]')).toHaveLength(0)

  const styleList = screen.getByRole("tablist", { name: "Style" })
  expect(within(styleList).getAllByRole("tab")).toHaveLength(2)
  const cleanWarmTab = screen.getByTestId(tid.appearanceStyleOption("clean-warm"))
  fireEvent.click(cleanWarmTab)
  expect(cleanWarmTab).toHaveAttribute("aria-selected", "true")
  expect(readPersonalAppearance().stylePack).toBe("clean-warm")
})

it("keeps palette cards container-adaptive with rem typography and ellipsis protection", () => {
  expect(appearanceStylesCss).toContain("repeat(auto-fit, minmax(min(100%, 148px), 1fr))")
  expect(appearanceStylesCss).not.toMatch(/@media\s*\(\s*min-width:\s*640px\s*\)/)
  expect(appearanceStylesCss).toMatch(/\.paletteName\s*\{[^}]*font-size:\s*0\.8125rem/)
  expect(appearanceStylesCss).toMatch(/\.paletteName\s*\{[^}]*overflow:\s*hidden/)
  expect(appearanceStylesCss).toMatch(/\.paletteName\s*\{[^}]*text-overflow:\s*ellipsis/)
  expect(appearanceStylesCss).toMatch(/\.modeLabel\s*\{[^}]*font-size:\s*0\.75rem/)
})

it("restores previous text labels and updates root text scale from the Text size Tabs control", () => {
  render(<AppearanceSettings />)
  const textSizeList = screen.getByRole("tablist", { name: "Text size" })
  const textSizeTabs = within(textSizeList).getAllByRole("tab")
  expect(textSizeTabs.map((tab) => tab.textContent?.trim())).toEqual([
    "Compact",
    "Default",
    "Large",
    "Extra Large",
  ])
  expect(within(textSizeList).getByRole("tab", { name: "Default" })).toHaveAttribute("aria-selected", "true")

  fireEvent.click(within(textSizeList).getByRole("tab", { name: "Large" }))
  expect(document.documentElement.getAttribute(TEXT_SCALE_ATTR)).toBe("large")
  expect(within(textSizeList).getByRole("tab", { name: "Large" })).toHaveAttribute("aria-selected", "true")
})

it("runs circular ripple View Transition on pointer click and button-center fallback on keyboard activation", async () => {
  const originalStartViewTransition = document.startViewTransition
  const originalAnimate = document.documentElement.animate
  const originalMatchMedia = window.matchMedia
  const animateMock = vi.fn()
  let rootStateInsideCallback: {
    hasDarkClass: boolean
    modeAttr: string | null
    tnMode: string | null
    colorScheme: string
    switchingAttr: string | null
  } | null = null
  const startViewTransitionMock = vi.fn((cb: () => void) => {
    cb()
    rootStateInsideCallback = {
      hasDarkClass: document.documentElement.classList.contains("dark"),
      modeAttr: document.documentElement.getAttribute(THEME_MODE_ATTR),
      tnMode: document.documentElement.getAttribute("data-tn-mode"),
      colorScheme: document.documentElement.style.colorScheme,
      switchingAttr: document.documentElement.getAttribute(THEME_SWITCHING_ATTR),
    }
    return {
      ready: Promise.resolve(),
      finished: Promise.resolve(),
      updateCallbackDone: Promise.resolve(),
      skipTransition: vi.fn(),
    } as unknown as ViewTransition
  })

  Object.defineProperty(document, "startViewTransition", {
    configurable: true,
    value: startViewTransitionMock,
  })
  Object.defineProperty(document.documentElement, "animate", {
    configurable: true,
    value: animateMock,
  })
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn().mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  })

  try {
    state.theme = "light"
    render(<AppearanceSettings />)

    const darkBtn = screen.getByRole("button", { name: "Dark" })
    fireEvent.click(darkBtn, { clientX: 200, clientY: 150 })

    expect(startViewTransitionMock).toHaveBeenCalledTimes(1)
    expect(state.setTheme).toHaveBeenCalledExactlyOnceWith("dark")
    expect(rootStateInsideCallback).toEqual({
      hasDarkClass: true,
      modeAttr: "dark",
      tnMode: "dark",
      colorScheme: "dark",
      switchingAttr: "true",
    })
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")
    await Promise.resolve()
    const vw = Math.max(window.innerWidth, document.documentElement.clientWidth)
    const vh = Math.max(window.innerHeight, document.documentElement.clientHeight)
    const expectedPointerR = Math.ceil(
      Math.hypot(
        Math.max(200, vw - 200),
        Math.max(150, vh - 150),
      ),
    ) + 1
    expect(animateMock).toHaveBeenCalledWith(
      {
        clipPath: [
          "circle(0px at 200px 150px)",
          `circle(${expectedPointerR}px at 200px 150px)`,
        ],
      },
      {
        duration: 450,
        easing: "ease-in",
        fill: "both",
        pseudoElement: "::view-transition-new(root)",
      },
    )

    // Keyboard activation (clientX=0, clientY=0) centers ripple on the clicked button
    animateMock.mockClear()
    startViewTransitionMock.mockClear()
    state.setTheme.mockClear()
    const systemBtn = screen.getByRole("button", { name: "System" })
    vi.spyOn(systemBtn, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 80,
      width: 120,
      height: 60,
      right: 220,
      bottom: 140,
      x: 100,
      y: 80,
      toJSON: () => ({}),
    })
    fireEvent.click(systemBtn, { clientX: 0, clientY: 0 })

    expect(startViewTransitionMock).toHaveBeenCalledTimes(1)
    expect(state.setTheme).toHaveBeenCalledExactlyOnceWith("system")
    await Promise.resolve()
    const cx = 160
    const cy = 110
    const expectedCenterR = Math.ceil(
      Math.hypot(
        Math.max(cx, vw - cx),
        Math.max(cy, vh - cy),
      ),
    ) + 1
    expect(animateMock).toHaveBeenCalledWith(
      {
        clipPath: [
          `circle(0px at ${cx}px ${cy}px)`,
          `circle(${expectedCenterR}px at ${cx}px ${cy}px)`,
        ],
      },
      {
        duration: 450,
        easing: "ease-in",
        fill: "both",
        pseudoElement: "::view-transition-new(root)",
      },
    )

    // Clicking the already-active theme is a no-op
    startViewTransitionMock.mockClear()
    state.setTheme.mockClear()
    fireEvent.click(screen.getByRole("button", { name: "Light" }))
    expect(startViewTransitionMock).not.toHaveBeenCalled()
    expect(state.setTheme).not.toHaveBeenCalled()

    // Light -> System when OS is already Light skips the ripple but still persists "system"
    document.documentElement.classList.remove("dark")
    document.documentElement.classList.add("light")
    document.documentElement.setAttribute(THEME_MODE_ATTR, "light")
    document.documentElement.setAttribute("data-tn-mode", "light")
    state.resolvedTheme = "light"
    startViewTransitionMock.mockClear()
    state.setTheme.mockClear()
    fireEvent.click(screen.getByRole("button", { name: "System" }), { clientX: 80, clientY: 90 })
    expect(state.setTheme).toHaveBeenCalledExactlyOnceWith("system")
    expect(startViewTransitionMock).not.toHaveBeenCalled()
  } finally {
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: originalStartViewTransition,
    })
    Object.defineProperty(document.documentElement, "animate", {
      configurable: true,
      value: originalAnimate,
    })
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: originalMatchMedia,
    })
  }
})

it("falls back directly to setTheme when prefers-reduced-motion is active or startViewTransition is unavailable", () => {
  const originalStartViewTransition = document.startViewTransition
  const originalAnimate = document.documentElement.animate
  const originalMatchMedia = window.matchMedia
  const animateMock = vi.fn()
  const startViewTransitionMock = vi.fn()

  Object.defineProperty(document, "startViewTransition", {
    configurable: true,
    value: startViewTransitionMock,
  })
  Object.defineProperty(document.documentElement, "animate", {
    configurable: true,
    value: animateMock,
  })
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn().mockReturnValue({
      matches: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  })

  try {
    state.theme = "light"
    const view = render(<AppearanceSettings />)
    fireEvent.click(screen.getByRole("button", { name: "Dark" }), { clientX: 50, clientY: 50 })
    expect(state.setTheme).toHaveBeenCalledExactlyOnceWith("dark")
    expect(startViewTransitionMock).not.toHaveBeenCalled()
    expect(animateMock).not.toHaveBeenCalled()

    // Unsupported API path (startViewTransition missing, reduced-motion false)
    state.setTheme.mockClear()
    state.resolvedTheme = "dark"
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: undefined,
    })
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn().mockReturnValue({ matches: false }),
    })
    fireEvent.click(screen.getByRole("button", { name: "System" }), { clientX: 50, clientY: 50 })
    expect(state.setTheme).toHaveBeenCalledExactlyOnceWith("system")
    expect(animateMock).not.toHaveBeenCalled()
    view.unmount()
  } finally {
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: originalStartViewTransition,
    })
    Object.defineProperty(document.documentElement, "animate", {
      configurable: true,
      value: originalAnimate,
    })
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: originalMatchMedia,
    })
  }
})

it("holds data-theme-switching across a palette switch double-rAF while a theme mode ripple is active", async () => {
  const originalStartViewTransition = document.startViewTransition
  const originalAnimate = document.documentElement.animate
  const originalMatchMedia = window.matchMedia
  const rafCallbacks = new Map<number, FrameRequestCallback>()
  let nextRafId = 1
  const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    const id = nextRafId++
    rafCallbacks.set(id, cb)
    return id
  })
  const cancelRafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    rafCallbacks.delete(id)
  })
  const flushNextRaf = () => {
    const entry = rafCallbacks.entries().next().value as [number, FrameRequestCallback] | undefined
    if (!entry) return
    rafCallbacks.delete(entry[0])
    entry[1](16)
  }

  let resolveFinished!: () => void
  Object.defineProperty(document, "startViewTransition", {
    configurable: true,
    value: vi.fn((cb: () => void) => {
      cb()
      return {
        ready: Promise.resolve(),
        finished: new Promise<void>((resolve) => { resolveFinished = resolve }),
        updateCallbackDone: Promise.resolve(),
        skipTransition: vi.fn(),
      } as unknown as ViewTransition
    }),
  })
  Object.defineProperty(document.documentElement, "animate", {
    configurable: true,
    value: vi.fn(),
  })
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn().mockReturnValue({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }),
  })

  try {
    state.theme = "light"
    const view = render(<AppearanceSettings />)
    fireEvent.click(screen.getByRole("button", { name: "Dark" }), { clientX: 180, clientY: 120 })
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

    // Competing palette update mid-ripple schedules double-rAF but cannot strip VT guard
    fireEvent.click(screen.getByTestId(tid.appearancePresetOption("matcha")))
    flushNextRaf()
    flushNextRaf()
    expect(document.documentElement.getAttribute(THEME_SWITCHING_ATTR)).toBe("true")

    resolveFinished()
    await vi.waitFor(() => {
      expect(document.documentElement.hasAttribute(THEME_SWITCHING_ATTR)).toBe(false)
    })
    view.unmount()
  } finally {
    rafSpy.mockRestore()
    cancelRafSpy.mockRestore()
    Object.defineProperty(document, "startViewTransition", {
      configurable: true,
      value: originalStartViewTransition,
    })
    Object.defineProperty(document.documentElement, "animate", {
      configurable: true,
      value: originalAnimate,
    })
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: originalMatchMedia,
    })
  }
})

it("keeps Appearance settings rows synchronized under one @container breakpoint with native tab sizing", () => {
  const view = render(<AppearanceSettings />)
  const card = view.container.querySelector<HTMLElement>('[data-slot="appearance-settings-group"]')
  expect(card).not.toBeNull()
  expect(card!).toHaveClass("@container")

  const rows = Array.from(card!.children) as HTMLElement[]
  expect(rows).toHaveLength(2)
  for (const row of rows) {
    expect(row).toHaveClass("flex-col", "@md:flex-row")
    expect(row).not.toHaveClass("flex-wrap")
    expect(row.className).not.toMatch(/\bborder-[tb]\b|\bdivide-y\b/)
  }
  expect(screen.queryByTestId(tid.settingsLanguageSelect)).not.toBeInTheDocument()

  for (const listName of ["Text size", "Style"]) {
    const tablist = screen.getByRole("tablist", { name: listName })
    const tabsRoot = tablist.closest<HTMLElement>('[data-slot="tabs"]')
    expect(tabsRoot).not.toBeNull()
    expect(tabsRoot!).not.toHaveClass("w-full")
    expect(tabsRoot!.className).not.toContain("max-sm:")
    expect(tablist).not.toHaveClass("min-w-full", "w-full", "gap-0", "justify-between")
    expect(tablist.className).not.toContain("max-sm:")
    for (const tab of within(tablist).getAllByRole("tab")) {
      expect(tab).not.toHaveClass("flex-1", "flex-auto", "px-1")
      expect(tab.className).not.toMatch(/(?:^|\s|[:/])px-1(?:\s|$)/)
      expect(tab.className).not.toContain("max-sm:")
    }
  }
  view.unmount()
})

it("synchronously flushes --app-edge-fade-color on Style and Palette switches", () => {
  document.body.style.backgroundColor = "rgb(255, 255, 255)"
  document.body.style.removeProperty("--app-edge-fade-color")
  const view = render(<AppearanceSettings />)
  try {
    fireEvent.click(screen.getByTestId(tid.appearanceStyleOption("clean-warm")))
    expect(document.body.style.getPropertyValue("--app-edge-fade-color")).toBe("rgb(255, 255, 255)")

    document.body.style.backgroundColor = "rgb(245, 240, 232)"
    fireEvent.click(screen.getByTestId(tid.appearancePresetOption("terracotta")))
    expect(document.body.style.getPropertyValue("--app-edge-fade-color")).toBe("rgb(245, 240, 232)")
  } finally {
    view.unmount()
    document.body.style.backgroundColor = ""
    document.body.style.removeProperty("--app-edge-fade-color")
  }
})

it("keeps FieldSet block-laid-out with legend as direct first child to avoid WebKit legend shift", () => {
  const view = render(<AppearanceSettings />)
  const fieldsets = Array.from(view.container.querySelectorAll<HTMLFieldSetElement>("fieldset"))
  expect(fieldsets).toHaveLength(2)
  for (const fieldset of fieldsets) {
    expect(fieldset.classList.contains("block")).toBe(true)
    expect(fieldset.classList.contains("flex")).toBe(false)
    expect(fieldset.classList.contains("flex-col")).toBe(false)
    expect(fieldset.classList.contains("grid")).toBe(false)
    expect(fieldset.firstElementChild?.tagName).toBe("LEGEND")
  }
  view.unmount()
})

it("isolates Theme mode re-renders from Text size and Style Tabs to avoid TabsIndicator layout thrash", () => {
  state.theme = "light"
  state.resolvedTheme = "light"
  const view = render(<AppearanceSettings />)
  const textSizeList = screen.getByRole("tablist", { name: "Text size" })
  const styleList = screen.getByRole("tablist", { name: "Style" })
  const computedSpy = vi.spyOn(window, "getComputedStyle")
  computedSpy.mockClear()

  try {
    state.theme = "dark"
    state.resolvedTheme = "dark"
    view.rerender(<AppearanceSettings />)

    expect(screen.getByRole("button", { name: "Dark" })).toHaveAttribute("aria-pressed", "true")
    const tabReads = computedSpy.mock.calls.filter(([el]) => (
      el instanceof Element && (textSizeList.contains(el) || styleList.contains(el))
    ))
    expect(tabReads).toHaveLength(0)
  } finally {
    computedSpy.mockRestore()
    view.unmount()
  }
})
