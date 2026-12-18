import { createElement, type PropsWithChildren } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@/test/react-dom-harness"
import {
  MESSAGE_BLOCK_EXPANDED_STORAGE_KEY,
  usePersistedBlockExpanded,
} from "@/hooks/community/use-message-block-actions"
import { ThemePackProvider } from "@/lib/theme/theme-context"
import {
  setServerThemeModeOverride,
  setServerThemeOptOut,
  useServerThemeOptOut,
  useServerThemeScope,
} from "@/lib/theme/theme-scope"
import { clearAccountLocalStorage } from "./account-local-storage"

vi.mock("next/navigation", () => ({
  usePathname: () => "/c",
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({
    theme: "light",
    resolvedTheme: "light",
    systemTheme: "light",
  }),
}))

const themeWrapper = ({ children }: PropsWithChildren) =>
  createElement(ThemePackProvider, null, children)

describe("account-local-storage in-memory cache resets", () => {
  beforeEach(() => {
    window.localStorage.clear()
    clearAccountLocalStorage()
  })

  it("resets use-message-block-actions in-memory expanded cache when clearAccountLocalStorage runs", () => {
    const view = renderHook(() => usePersistedBlockExpanded("msg_private_1:code:0"))
    expect(view.result.current[0]).toBe(false)

    act(() => {
      view.result.current[1](true)
    })
    expect(view.result.current[0]).toBe(true)
    expect(window.localStorage.getItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY)).toContain("msg_private_1:code:0")

    act(() => {
      clearAccountLocalStorage("user-a")
    })
    expect(window.localStorage.getItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY)).toBeNull()
    expect(view.result.current[0]).toBe(false)

    view.unmount()
    const nextAccountView = renderHook(() => usePersistedBlockExpanded("msg_private_1:code:0"))
    expect(nextAccountView.result.current[0]).toBe(false)
  })

  it("resets theme-scope opt-out and mode-override in-memory caches when clearAccountLocalStorage runs", () => {
    const serverThemeRaw = JSON.stringify({ v: 1, pack: "technostalgia", mode: "dark" })
    const optOutView = renderHook(() => useServerThemeOptOut("srv_private_1"))
    const scopeView = renderHook(
      () => useServerThemeScope("srv_private_1", serverThemeRaw),
      { wrapper: themeWrapper },
    )

    expect(optOutView.result.current).toBe(false)
    expect(scopeView.result.current?.mode).toBe("dark")

    act(() => {
      setServerThemeModeOverride("srv_private_1", "light")
    })
    expect(window.localStorage.getItem("alook-server-theme-mode-overrides")).toContain("srv_private_1")
    expect(scopeView.result.current).toBeNull()

    act(() => {
      setServerThemeOptOut("srv_private_1", true)
    })
    expect(window.localStorage.getItem("alook-server-theme-opt-outs")).toContain("srv_private_1")
    expect(optOutView.result.current).toBe(true)
    expect(scopeView.result.current).toBeNull()

    act(() => {
      clearAccountLocalStorage("user-a")
    })
    expect(window.localStorage.getItem("alook-server-theme-mode-overrides")).toBeNull()
    expect(window.localStorage.getItem("alook-server-theme-opt-outs")).toBeNull()
    expect(optOutView.result.current).toBe(false)
    expect(scopeView.result.current?.mode).toBe("dark")
  })
})
