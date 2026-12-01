import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@/test/react-dom-harness"
import {
  THEME_MODE_ATTR,
  THEME_PACK_ATTR,
  THEME_PACK_CHANGE_EVENT,
  THEME_PACK_STORAGE_KEY,
} from "./registry"
import { THEME_PACK_BODY_CLASSES } from "./theme-styles"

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
  const { packId, activePackId, isAppRoute, effectiveMode, setPackId } = useThemePack()
  return (
    <div>
      <span data-testid="pack-id">{packId}</span>
      <span data-testid="active-pack-id">{activePackId}</span>
      <span data-testid="is-app-route">{String(isAppRoute)}</span>
      <span data-testid="effective-mode">{effectiveMode}</span>
      <button type="button" onClick={() => setPackId("vercel")}>Use Vercel</button>
      <button type="button" onClick={() => setPackId("technostalgia")}>Use Technostalgia</button>
    </div>
  )
}

beforeEach(() => {
  mocks.pathname = "/c"
  mocks.theme = "light"
  mocks.resolvedTheme = "light"
  mocks.systemTheme = "light"
  localStorage.removeItem(THEME_PACK_STORAGE_KEY)
  document.documentElement.removeAttribute(THEME_PACK_ATTR)
  document.documentElement.removeAttribute(THEME_MODE_ATTR)
  document.documentElement.removeAttribute("data-tn-mode")
  document.documentElement.classList.remove("dark", "light")
  document.body.className = ""
})

afterEach(() => {
  localStorage.removeItem(THEME_PACK_STORAGE_KEY)
  document.documentElement.removeAttribute(THEME_PACK_ATTR)
  document.documentElement.removeAttribute(THEME_MODE_ATTR)
  document.documentElement.removeAttribute("data-tn-mode")
  document.documentElement.classList.remove("dark", "light")
  document.body.className = ""
})

describe("ThemePackProvider", () => {
  it("switches cleanly between technostalgia (light) and dark-only vercel on /c routes", () => {
    const events: Event[] = []
    const onPackChange = (event: Event) => events.push(event)
    window.addEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
    try {
      render(
        <ThemePackProvider>
          <Probe />
        </ThemePackProvider>,
      )
      expect(screen.getByTestId("active-pack-id")).toHaveTextContent("technostalgia")
      expect(document.body.classList.contains(THEME_PACK_BODY_CLASSES.technostalgia)).toBe(true)
      expect(document.body.classList.contains(THEME_PACK_BODY_CLASSES.vercel)).toBe(false)

      fireEvent.click(screen.getByRole("button", { name: "Use Vercel" }))
      expect(localStorage.getItem(THEME_PACK_STORAGE_KEY)).toBe("vercel")
      expect(screen.getByTestId("active-pack-id")).toHaveTextContent("vercel")
      expect(screen.getByTestId("effective-mode")).toHaveTextContent("dark")
      expect(document.documentElement.getAttribute(THEME_PACK_ATTR)).toBe("vercel")
      expect(document.documentElement.getAttribute(THEME_MODE_ATTR)).toBe("dark")
      expect(document.documentElement.classList.contains("dark")).toBe(true)
      expect(document.body.classList.contains(THEME_PACK_BODY_CLASSES.vercel)).toBe(true)
      expect(document.body.classList.contains(THEME_PACK_BODY_CLASSES.technostalgia)).toBe(false)
      expect(document.documentElement.style.getPropertyValue("--app-startup-background")).toBe("#000000")

      fireEvent.click(screen.getByRole("button", { name: "Use Technostalgia" }))
      expect(screen.getByTestId("active-pack-id")).toHaveTextContent("technostalgia")
      expect(screen.getByTestId("effective-mode")).toHaveTextContent("light")
      expect(document.documentElement.classList.contains("dark")).toBe(false)
      expect(document.documentElement.classList.contains("light")).toBe(true)
      expect(document.documentElement.getAttribute(THEME_MODE_ATTR)).toBe("light")
      expect(document.body.classList.contains(THEME_PACK_BODY_CLASSES.technostalgia)).toBe(true)
      expect(document.body.classList.contains(THEME_PACK_BODY_CLASSES.vercel)).toBe(false)
      expect(document.documentElement.style.getPropertyValue("--app-startup-background")).toBe("#faf6ee")
      expect(events.length).toBeGreaterThanOrEqual(2)
    } finally {
      window.removeEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
    }
  })

  it("keeps external marketing routes scoped to technostalgia even when vercel is saved", () => {
    localStorage.setItem(THEME_PACK_STORAGE_KEY, "vercel")
    mocks.pathname = "/pricing"
    render(
      <ThemePackProvider>
        <Probe />
      </ThemePackProvider>,
    )
    expect(screen.getByTestId("is-app-route")).toHaveTextContent("false")
    expect(screen.getByTestId("pack-id")).toHaveTextContent("vercel")
    expect(screen.getByTestId("active-pack-id")).toHaveTextContent("technostalgia")
    expect(document.body.classList.contains(THEME_PACK_BODY_CLASSES.technostalgia)).toBe(true)
    expect(document.body.classList.contains(THEME_PACK_BODY_CLASSES.vercel)).toBe(false)
  })

  it("updates startup background when resolved mode switches to dark on technostalgia", () => {
    const view = render(
      <ThemePackProvider>
        <Probe />
      </ThemePackProvider>,
    )
    expect(document.documentElement.style.getPropertyValue("--app-startup-background")).toBe("#faf6ee")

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
  })
})
