import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, screen } from "@/test/react-dom-harness"
import {
  THEME_PACK_ATTR,
  THEME_PACK_CHANGE_EVENT,
} from "./registry"
import { DEFAULT_THEME_PACK_BODY_CLASS } from "./theme-styles"

const LEGACY_THEME_PACK_STORAGE_KEY = "alook-theme-pack"

const mocks = vi.hoisted(() => ({
  pathname: "/c",
  theme: "light" as string | undefined,
  resolvedTheme: "light" as string | undefined,
  systemTheme: "light" as string | undefined,
}))

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({
    theme: mocks.theme,
    resolvedTheme: mocks.resolvedTheme,
    systemTheme: mocks.systemTheme,
  }),
}))

import { ThemePackProvider, useThemePack } from "./theme-context"

function Probe() {
  const { packId, activePackId, isAppRoute, effectiveMode } = useThemePack()
  return (
    <div>
      <span data-testid="pack-id">{packId}</span>
      <span data-testid="active-pack-id">{activePackId}</span>
      <span data-testid="is-app-route">{String(isAppRoute)}</span>
      <span data-testid="effective-mode">{effectiveMode}</span>
    </div>
  )
}

beforeEach(() => {
  mocks.pathname = "/c"
  mocks.theme = "light"
  mocks.resolvedTheme = "light"
  mocks.systemTheme = "light"
  localStorage.removeItem(LEGACY_THEME_PACK_STORAGE_KEY)
  document.documentElement.removeAttribute(THEME_PACK_ATTR)
  document.body.className = ""
})

afterEach(() => {
  localStorage.removeItem(LEGACY_THEME_PACK_STORAGE_KEY)
  document.documentElement.removeAttribute(THEME_PACK_ATTR)
  document.body.className = ""
})

describe("ThemePackProvider", () => {
  it("applies default theme pack metadata and ignores stale personal localStorage server themes on /c routes", () => {
    localStorage.setItem(LEGACY_THEME_PACK_STORAGE_KEY, "shipmas")
    const events: Event[] = []
    const onPackChange = (event: Event) => events.push(event)
    window.addEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
    try {
      render(
        <ThemePackProvider>
          <Probe />
        </ThemePackProvider>,
      )
      expect(screen.getByTestId("pack-id")).toHaveTextContent("technostalgia")
      expect(screen.getByTestId("active-pack-id")).toHaveTextContent("technostalgia")
      expect(screen.getByTestId("is-app-route")).toHaveTextContent("true")
      expect(screen.getByTestId("effective-mode")).toHaveTextContent("light")
      expect(document.documentElement.getAttribute(THEME_PACK_ATTR)).toBe("technostalgia")
      expect(document.body.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(true)
      expect(events.length).toBeGreaterThanOrEqual(1)
    } finally {
      window.removeEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
    }
  })

  it("keeps external marketing routes scoped to technostalgia", () => {
    mocks.pathname = "/pricing"
    render(
      <ThemePackProvider>
        <Probe />
      </ThemePackProvider>,
    )
    expect(screen.getByTestId("is-app-route")).toHaveTextContent("false")
    expect(screen.getByTestId("active-pack-id")).toHaveTextContent("technostalgia")
    expect(document.body.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(true)
  })

  it("updates startup background and notifies listeners when resolved mode switches to dark", () => {
    const events: Event[] = []
    const onPackChange = (event: Event) => events.push(event)
    window.addEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
    try {
      const view = render(
        <ThemePackProvider>
          <Probe />
        </ThemePackProvider>,
      )
      expect(document.documentElement.style.getPropertyValue("--app-startup-background")).toBe("#faf6ee")
      const countBeforeSwitch = events.length

      mocks.theme = "dark"
      mocks.resolvedTheme = "dark"
      act(() => {
        view.rerender(
          <ThemePackProvider>
            <Probe />
          </ThemePackProvider>,
        )
      })
      expect(screen.getByTestId("effective-mode")).toHaveTextContent("dark")
      expect(document.documentElement.style.getPropertyValue("--app-startup-background")).toBe("#000000")
      expect(events.length).toBeGreaterThan(countBeforeSwitch)
    } finally {
      window.removeEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
    }
  })

  it("updates --app-startup-background on mode switch when data-alook-style is set without a shell scope", () => {
    document.documentElement.setAttribute("data-alook-style", "clean-warm")
    document.documentElement.style.setProperty("--app-startup-background", "#ffffff")
    try {
      const view = render(
        <ThemePackProvider>
          <Probe />
        </ThemePackProvider>,
      )
      expect(document.documentElement.style.getPropertyValue("--app-startup-background")).toBe("#ffffff")

      mocks.theme = "dark"
      mocks.resolvedTheme = "dark"
      act(() => {
        view.rerender(
          <ThemePackProvider>
            <Probe />
          </ThemePackProvider>,
        )
      })
      expect(document.documentElement.style.getPropertyValue("--app-startup-background")).toBe("#0d0f12")
    } finally {
      document.documentElement.removeAttribute("data-alook-style")
    }
  })

  it("bootstrap script resolves stored dark theme, ignores stale server pack storage, and replaces media-scoped theme-color metas", async () => {
    const { buildThemePackBootstrapScript } = await import("./registry-core")
    const themePackBootstrapScript = buildThemePackBootstrapScript()
    const lightMeta = document.createElement("meta")
    lightMeta.name = "theme-color"
    lightMeta.media = "(prefers-color-scheme: light)"
    lightMeta.content = "#faf6ee"
    const darkMeta = document.createElement("meta")
    darkMeta.name = "theme-color"
    darkMeta.media = "(prefers-color-scheme: dark)"
    darkMeta.content = "#000000"
    document.head.appendChild(lightMeta)
    document.head.appendChild(darkMeta)
    document.documentElement.classList.remove("dark", "light")
    document.documentElement.style.removeProperty("--app-startup-background")
    document.documentElement.style.backgroundColor = ""
    document.documentElement.style.colorScheme = ""
    localStorage.setItem(LEGACY_THEME_PACK_STORAGE_KEY, "shipmas")
    localStorage.setItem("theme", "dark")
    try {
      new Function(themePackBootstrapScript)()
      expect(document.documentElement.getAttribute(THEME_PACK_ATTR)).toBe("technostalgia")
      expect(document.documentElement.style.getPropertyValue("--app-startup-background")).toBe("#000000")
      expect(document.documentElement.style.backgroundColor).toBe("rgb(0, 0, 0)")
      expect(document.documentElement.style.colorScheme).toBe("dark")
      const metas = Array.from(document.head.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'))
      expect(metas).toHaveLength(1)
      expect(metas[0]!.content).toBe("#000000")
      expect(metas[0]!.hasAttribute("media")).toBe(false)
    } finally {
      localStorage.removeItem("theme")
      localStorage.removeItem(LEGACY_THEME_PACK_STORAGE_KEY)
      document.head.querySelectorAll('meta[name="theme-color"]').forEach((meta) => meta.remove())
      document.documentElement.style.backgroundColor = ""
      document.documentElement.style.colorScheme = ""
    }
  })
})
