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
import {
  bindAccountLocalStorageOwner,
  clearAccountLocalStorage,
  LOCAL_STORAGE_EXEMPTIONS,
  LOCAL_STORAGE_OWNER_KEY,
} from "./account-local-storage"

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

  it("clears every pre-auth-cleared exemption key on both logout and account switch in real DOM storage", () => {
    const assertCleared = (key: string) => {
      for (const payload of [
        JSON.stringify({ accountId: "user-a", armedAt: 1 }),
        JSON.stringify({ firstLandingPage: "/pricing" }),
        "{not-json",
      ]) {
        window.localStorage.clear()
        bindAccountLocalStorageOwner("user-a")
        window.localStorage.setItem(key, payload)
        clearAccountLocalStorage("user-a")
        expect(window.localStorage.getItem(key), `${key} must be cleared on logout`).toBeNull()

        window.localStorage.clear()
        bindAccountLocalStorageOwner("user-a")
        window.localStorage.setItem(key, payload)
        bindAccountLocalStorageOwner("user-b")
        expect(window.localStorage.getItem(key), `${key} must be cleared on account switch A -> B`).toBeNull()
        expect(window.localStorage.getItem(LOCAL_STORAGE_OWNER_KEY)).toBe("user-b")
      }
    }

    const preAuthClearedKeys = LOCAL_STORAGE_EXEMPTIONS
      .filter((entry) => entry.kind === "pre-auth-cleared")
      .map((entry) => entry.key)
    expect(preAuthClearedKeys.length).toBeGreaterThan(0)
    for (const key of preAuthClearedKeys) assertCleared(key)

    const preAuthPayload = JSON.stringify({ accountId: null, entrySource: "landing", armedAt: 1 })
    window.localStorage.clear()
    window.localStorage.setItem("alook:first-human-message-pending", preAuthPayload)
    bindAccountLocalStorageOwner("user-a")
    expect(window.localStorage.getItem("alook:first-human-message-pending")).toBe(preAuthPayload)
    clearAccountLocalStorage("user-a")
    expect(window.localStorage.getItem("alook:first-human-message-pending")).toBe(preAuthPayload)

    // Negative guard: any key falsely tagged "pre-auth-cleared" without real clearing must fail immediately.
    expect(() => assertCleared("alook:falsely-tagged-pre-auth-key")).toThrow()
  })
})
