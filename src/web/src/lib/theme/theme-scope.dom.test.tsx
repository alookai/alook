import { useEffect, useRef } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  IMMUTABLE_THEME_TOKENS,
  THEME_PALETTE_PRESETS,
  derivePaletteTokens,
} from "@alook/shared/server-theme"
import { act, render, screen, waitFor } from "@/test/react-dom-harness"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { SwipePortal, SwipeRoot } from "@/components/ui/swipe-container"
import { THEME_PACK_ATTR } from "./registry"
import { invalidateThemeColorCache } from "./registry-core"
import {
  holdThemeSwitchGuardForTransition,
  releaseThemeSwitchGuardForTransition,
} from "./theme-switch-guard"
import {
  DEFAULT_THEME_PACK_BODY_CLASS,
  getLoadedThemePackBodyClass,
  getLoadedThemePackDecorations,
  isThemePackLoaded,
} from "./theme-styles"
import {
  THEME_PORTAL_HOST_ATTR,
  THEME_SCOPE_MODE_ATTR,
  compileServerThemeTokenOverrides,
} from "./pack-contract"
import { ThemePackProvider, useScopedThemeHost } from "./theme-context"
import {
  ThemeScopeProvider,
  createThemeScope,
  resolveServerThemePackSlug,
  resolveServerThemeScope,
  setServerThemeModeOverride,
  setServerThemeOptOut,
  useServerThemeScope,
  useSyncShellActiveSidebarSeam,
  useThemeScope,
} from "./theme-scope"
import { useThemePackDecorations } from "./pack-decorations"
import { usePreloadServerThemePacks } from "@/hooks/use-preload-server-theme-packs"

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

function ScopeProbe() {
  const scope = useThemeScope()
  return (
    <div>
      <span data-testid="scope-id">{scope.scopeId}</span>
      <span data-testid="scope-pack">{scope.packId}</span>
      <span data-testid="scope-mode">{scope.mode}</span>
      <span data-testid="scope-dark">{String(scope.isDark)}</span>
    </div>
  )
}

function ScopedHostShell({ active }: { active: boolean }) {
  useScopedThemeHost(active)
  return <div data-testid="scoped-host-marker" />
}

beforeEach(() => {
  mocks.pathname = "/c"
  mocks.theme = "light"
  mocks.resolvedTheme = "light"
  mocks.systemTheme = "light"
  document.body.className = ""
  document.documentElement.removeAttribute(THEME_PACK_ATTR)
  localStorage.clear()
})

afterEach(() => {
  document.querySelectorAll(`[${THEME_PORTAL_HOST_ATTR}]`).forEach((node) => node.remove())
  document.body.className = ""
  localStorage.clear()
})

describe("ThemeScopeProvider and scoped portal inheritance", () => {
  it("lazily loads non-default pack assets on demand and mounts a sibling portal host with pack class, independent mode, and token overrides", async () => {
    expect(isThemePackLoaded("technostalgia")).toBe(true)
    expect(isThemePackLoaded("festive-lights")).toBe(false)

    const serverScope = resolveServerThemeScope({
      serverId: "srv-1",
      serverThemeRaw: JSON.stringify({
        v: 1,
        pack: "festive-lights",
        mode: "dark",
        tokens: { dark: { accent: "#f2b84b", radiusScale: "sharp" } },
      }),
      userModeOverride: "dark",
      shellPackId: "technostalgia",
      shellMode: "light",
    })

    const view = render(
      <ThemePackProvider>
        <ThemeScopeProvider scope={serverScope}>
          <ScopeProbe />
          <Dialog open>
            <DialogContent>
              <DialogTitle>Festive Lights Server Settings</DialogTitle>
            </DialogContent>
          </Dialog>
        </ThemeScopeProvider>
      </ThemePackProvider>,
    )

    expect(screen.getByTestId("scope-id")).toHaveTextContent("server:srv-1")
    expect(screen.getByTestId("scope-pack")).toHaveTextContent("festive-lights")
    expect(screen.getByTestId("scope-mode")).toHaveTextContent("dark")
    expect(screen.getByTestId("scope-dark")).toHaveTextContent("true")

    const host = document.body.querySelector<HTMLDivElement>(
      `[${THEME_PORTAL_HOST_ATTR}="server:srv-1"]`,
    )
    expect(host).not.toBeNull()
    expect(host?.parentElement).toBe(document.body)
    expect(host?.getAttribute(THEME_PACK_ATTR)).toBe("festive-lights")
    expect(host?.getAttribute(THEME_SCOPE_MODE_ATTR)).toBe("dark")
    await waitFor(() => {
      expect(isThemePackLoaded("festive-lights")).toBe(true)
      expect(host?.classList.contains(getLoadedThemePackBodyClass("festive-lights"))).toBe(true)
    })
    expect(getLoadedThemePackDecorations("festive-lights")?.sidebarBackdrop).toBeDefined()
    expect(getLoadedThemePackDecorations("festive-lights")?.sidebarFooter).toBeDefined()
    expect(getLoadedThemePackDecorations("festive-lights")?.mainBackdrop).toBeDefined()
    expect(getLoadedThemePackDecorations("festive-lights")?.inviteBackdrop).toBeDefined()
    expect(host?.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(false)
    const expectedDarkPrimary = derivePaletteTokens({ accent: "#f2b84b" }, "dark")["--primary"]
    expect(host?.style.getPropertyValue("--primary")).toBe(expectedDarkPrimary)
    expect(host?.style.getPropertyValue("--radius")).toBe("0.375rem")
    expect(host?.style.getPropertyValue("--background")).toBe("")

    const dialogTitle = screen.getByText("Festive Lights Server Settings")
    expect(host?.contains(dialogTitle)).toBe(true)

    view.unmount()
    expect(
      document.body.querySelector(`[${THEME_PORTAL_HOST_ATTR}="server:srv-1"]`),
    ).toBeNull()
  })

  it("isolates light-in-dark server popovers into their own sibling portal host", () => {
    mocks.theme = "dark"
    mocks.resolvedTheme = "dark"
    const shellScope = createThemeScope({
      scopeId: "shell",
      packId: "technostalgia",
      mode: "dark",
    })
    const serverScope = createThemeScope({
      scopeId: "server:srv-light",
      packId: "technostalgia",
      mode: "light",
    })

    render(
      <ThemePackProvider>
        <ThemeScopeProvider scope={shellScope}>
          <ThemeScopeProvider scope={serverScope}>
            <ScopeProbe />
            <Popover open>
              <PopoverTrigger>Open</PopoverTrigger>
              <PopoverContent>Server Popover Body</PopoverContent>
            </Popover>
          </ThemeScopeProvider>
        </ThemeScopeProvider>
      </ThemePackProvider>,
    )

    expect(screen.getByTestId("scope-mode")).toHaveTextContent("light")
    expect(screen.getByTestId("scope-dark")).toHaveTextContent("false")

    const shellHost = document.body.querySelector<HTMLDivElement>(
      `[${THEME_PORTAL_HOST_ATTR}="shell"]`,
    )
    const serverHost = document.body.querySelector<HTMLDivElement>(
      `[${THEME_PORTAL_HOST_ATTR}="server:srv-light"]`,
    )
    expect(shellHost?.getAttribute(THEME_SCOPE_MODE_ATTR)).toBe("dark")
    expect(serverHost?.getAttribute(THEME_SCOPE_MODE_ATTR)).toBe("light")
    expect(serverHost?.contains(screen.getByText("Server Popover Body"))).toBe(true)
    expect(shellHost?.contains(screen.getByText("Server Popover Body"))).toBe(false)
  })

  it("removes global pack class from document.body while scoped host is mounted and restores on unmount", () => {
    const view = render(
      <ThemePackProvider>
        <ScopedHostShell active />
      </ThemePackProvider>,
    )
    expect(document.body.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(false)

    act(() => {
      view.rerender(
        <ThemePackProvider>
          <ScopedHostShell active={false} />
        </ThemePackProvider>,
      )
    })
    expect(document.body.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(true)
  })

  it("keeps nested dialogs interactive inside a scoped portal host", () => {
    const serverScope = createThemeScope({
      scopeId: "server:srv-nested",
      packId: "festive-lights",
      mode: "dark",
    })

    render(
      <ThemePackProvider>
        <ThemeScopeProvider scope={serverScope}>
          <Dialog open>
            <DialogContent>
              <DialogTitle>Parent Settings</DialogTitle>
              <Dialog open>
                <DialogContent>
                  <DialogTitle>Nested Confirmation</DialogTitle>
                </DialogContent>
              </Dialog>
            </DialogContent>
          </Dialog>
        </ThemeScopeProvider>
      </ThemePackProvider>,
    )

    const host = document.body.querySelector<HTMLDivElement>(
      `[${THEME_PORTAL_HOST_ATTR}="server:srv-nested"]`,
    )
    const nestedDialog = screen.getByRole("dialog", { name: "Nested Confirmation" })
    expect(host?.contains(nestedDialog)).toBe(true)
    expect(nestedDialog.closest("[data-base-ui-inert]")).toBeNull()
  })

  it("renders native Light festive-lights and ai-builders for light users and degrades explicit forced-dark configs to light-safe accent mode until opt-in", () => {
    const base = resolveServerThemeScope({
      serverId: "srv-2",
      serverThemeRaw: JSON.stringify({ v: 1, pack: "technostalgia", mode: "dark" }),
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    expect(base.mode).toBe("dark")
    expect(base.degradedToAccentOnly).toBe(false)

    const overridden = resolveServerThemeScope({
      serverId: "srv-2",
      serverThemeRaw: JSON.stringify({ v: 1, pack: "technostalgia", mode: "dark" }),
      userModeOverride: "light",
      shellPackId: "technostalgia",
      shellMode: "dark",
    })
    expect(overridden.mode).toBe("light")

    // Native dual-mode Light Festive Lights & AI Builders for Light users
    const festiveLightsLightNative = resolveServerThemeScope({
      serverId: "srv-festive-lights",
      serverThemeRaw: "festive-lights",
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    expect(festiveLightsLightNative.packId).toBe("festive-lights")
    expect(festiveLightsLightNative.mode).toBe("light")
    expect(festiveLightsLightNative.degradedToAccentOnly).toBe(false)

    const aiBuildersLightNative = resolveServerThemeScope({
      serverId: "srv-ai-builders",
      serverThemeRaw: "ai-builders",
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    expect(aiBuildersLightNative.packId).toBe("ai-builders")
    expect(aiBuildersLightNative.mode).toBe("light")
    expect(aiBuildersLightNative.degradedToAccentOnly).toBe(false)

    // Explicit forced-dark structured server config degrades cleanly for Light users until dark opt-in
    const forcedDarkFestiveLightsRaw = JSON.stringify({ v: 1, pack: "festive-lights", mode: "dark" })
    const festiveLightsLightSafe = resolveServerThemeScope({
      serverId: "srv-festive-lights",
      serverThemeRaw: forcedDarkFestiveLightsRaw,
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    const expectedFestiveLightsLight = derivePaletteTokens({ accent: "#c73518" }, "light")
    expect(festiveLightsLightSafe.packId).toBe("technostalgia")
    expect(festiveLightsLightSafe.mode).toBe("light")
    expect(festiveLightsLightSafe.degradedToAccentOnly).toBe(true)
    expect(festiveLightsLightSafe.sourcePackId).toBe("festive-lights")
    expect(festiveLightsLightSafe.inlineStyle?.["--primary"]).toBe(expectedFestiveLightsLight["--primary"])
    expect(festiveLightsLightSafe.inlineStyle?.["--tn-blue"]).toBe(expectedFestiveLightsLight["--tn-blue"])
    expect(festiveLightsLightSafe.inlineStyle?.["--background"]).toBeUndefined()

    const forcedDarkAiRaw = JSON.stringify({ v: 1, pack: "ai-builders", mode: "dark" })
    const aiBuildersLightSafe = resolveServerThemeScope({
      serverId: "srv-ai-builders",
      serverThemeRaw: forcedDarkAiRaw,
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    const expectedAiLight = derivePaletteTokens({ accent: "#2563eb" }, "light")
    expect(aiBuildersLightSafe.packId).toBe("technostalgia")
    expect(aiBuildersLightSafe.mode).toBe("light")
    expect(aiBuildersLightSafe.degradedToAccentOnly).toBe(true)
    expect(aiBuildersLightSafe.sourcePackId).toBe("ai-builders")
    expect(aiBuildersLightSafe.inlineStyle?.["--primary"]).toBe(expectedAiLight["--primary"])
    expect(aiBuildersLightSafe.inlineStyle?.["--tn-blue"]).toBe(expectedAiLight["--tn-blue"])

    const festiveLightsDarkOptIn = resolveServerThemeScope({
      serverId: "srv-festive-lights",
      serverThemeRaw: forcedDarkFestiveLightsRaw,
      userModeOverride: "dark",
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    expect(festiveLightsDarkOptIn.packId).toBe("festive-lights")
    expect(festiveLightsDarkOptIn.mode).toBe("dark")
    expect(festiveLightsDarkOptIn.degradedToAccentOnly).toBe(false)
    expect(festiveLightsDarkOptIn.sourcePackId).toBeUndefined()

    const festiveLightsForDarkUser = resolveServerThemeScope({
      serverId: "srv-festive-lights",
      serverThemeRaw: "festive-lights",
      shellPackId: "technostalgia",
      shellMode: "dark",
    })
    expect(festiveLightsForDarkUser.packId).toBe("festive-lights")
    expect(festiveLightsForDarkUser.mode).toBe("dark")
    expect(festiveLightsForDarkUser.degradedToAccentOnly).toBe(false)

    setServerThemeModeOverride("srv-2", "light")
    expect(localStorage.getItem("alook-server-theme-mode-overrides")).toContain("\"srv-2\":\"light\"")
    setServerThemeModeOverride("srv-2", "inherit")
    expect(localStorage.getItem("alook-server-theme-mode-overrides")).toBeNull()
  })

  it("compiles structured presets and customPalette via derivePaletteTokens and never overrides immutable tokens", () => {
    const presetScope = resolveServerThemeScope({
      serverId: "srv-preset",
      serverThemeRaw: JSON.stringify({
        v: 1,
        pack: "technostalgia",
        mode: "inherit",
        preset: "terracotta",
        surface: { radiusScale: "round", fontPreset: "serif", texture: "none" },
      }),
      shellPackId: "technostalgia",
      shellMode: "dark",
    })
    const expectedTerracotta = derivePaletteTokens(THEME_PALETTE_PRESETS.terracotta, "dark")
    expect(presetScope.packId).toBe("technostalgia")
    expect(presetScope.mode).toBe("dark")
    expect(presetScope.inlineStyle?.["--primary"]).toBe(expectedTerracotta["--primary"])
    expect(presetScope.inlineStyle?.["--tn-neon"]).toBe(expectedTerracotta["--tn-neon"])
    expect(presetScope.inlineStyle?.["--background"]).toBe(expectedTerracotta["--background"])
    expect(presetScope.inlineStyle?.["--radius"]).toBe("0.9375rem")
    expect(presetScope.inlineStyle?.["--font-sans"]).toContain("var(--font-literata)")
    expect(presetScope.inlineStyle?.["--tn-grain"]).toBe("none")

    const customScope = resolveServerThemeScope({
      serverId: "srv-custom",
      serverThemeRaw: JSON.stringify({
        v: 1,
        pack: "technostalgia",
        mode: "inherit",
        customPalette: { accent: "#4c7a57", surfaceTint: "#f2f5ef", tintStrength: 45 },
      }),
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    const expectedCustom = derivePaletteTokens(
      { accent: "#4c7a57", surfaceTint: "#f2f5ef", tintStrength: 45 },
      "light",
    )
    expect(customScope.inlineStyle?.["--primary"]).toBe(expectedCustom["--primary"])
    expect(customScope.inlineStyle?.["--sidebar"]).toBe(expectedCustom["--sidebar"])

    const legacyTokens = compileServerThemeTokenOverrides(
      { accent: "#b85a3a", radiusScale: "sharp" },
      "light",
    )
    expect(legacyTokens?.["--primary"]).toBe(derivePaletteTokens({ accent: "#b85a3a" }, "light")["--primary"])
    expect(legacyTokens?.["--radius"]).toBe("0.375rem")

    for (const immutableToken of IMMUTABLE_THEME_TOKENS) {
      expect(presetScope.inlineStyle?.[immutableToken]).toBeUndefined()
      expect(customScope.inlineStyle?.[immutableToken]).toBeUndefined()
      expect(legacyTokens?.[immutableToken]).toBeUndefined()
    }
  })

  it("falls back to the user's personal shell theme when opted out per server", () => {
    const optedOut = resolveServerThemeScope({
      serverId: "srv-festive-lights",
      serverThemeRaw: "festive-lights",
      userOptedOut: true,
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    expect(optedOut.packId).toBe("technostalgia")
    expect(optedOut.mode).toBe("light")
    expect(optedOut.inlineStyle).toBeUndefined()

    setServerThemeOptOut("srv-festive-lights", true)
    expect(localStorage.getItem("alook-server-theme-opt-outs")).toBe(JSON.stringify({ "srv-festive-lights": true }))
    setServerThemeOptOut("srv-festive-lights", false)
    expect(localStorage.getItem("alook-server-theme-opt-outs")).toBeNull()
  })

  it("reacts to light-safe degradation and 1-click dark opt-in via useServerThemeScope and keeps page SwipePortal dialogs scoped", () => {
    function ServerScopeProbe({ themeRaw }: { themeRaw: string | null }) {
      const serverScope = useServerThemeScope("srv-default", themeRaw)
      return (
        <span data-testid="resolved-server-scope">
          {serverScope
            ? `${serverScope.packId}:${serverScope.mode}:${serverScope.degradedToAccentOnly ? `degraded:${serverScope.sourcePackId}` : "full"}`
            : "none"}
        </span>
      )
    }

    const view = render(
      <ThemePackProvider>
        <ServerScopeProbe themeRaw={null} />
      </ThemePackProvider>,
    )
    expect(screen.getByTestId("resolved-server-scope")).toHaveTextContent("none")
    expect(document.body.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(true)

    view.rerender(
      <ThemePackProvider>
        <ServerScopeProbe themeRaw="festive-lights" />
      </ThemePackProvider>,
    )
    expect(screen.getByTestId("resolved-server-scope")).toHaveTextContent("festive-lights:light:full")

    const forcedDarkFestiveLights = JSON.stringify({ v: 1, pack: "festive-lights", mode: "dark" })
    view.rerender(
      <ThemePackProvider>
        <ServerScopeProbe themeRaw={forcedDarkFestiveLights} />
      </ThemePackProvider>,
    )
    expect(screen.getByTestId("resolved-server-scope")).toHaveTextContent(
      "technostalgia:light:degraded:festive-lights",
    )

    act(() => {
      setServerThemeModeOverride("srv-default", "dark")
    })
    expect(screen.getByTestId("resolved-server-scope")).toHaveTextContent("festive-lights:dark:full")

    act(() => {
      setServerThemeModeOverride("srv-default", "inherit")
    })
    expect(screen.getByTestId("resolved-server-scope")).toHaveTextContent(
      "technostalgia:light:degraded:festive-lights",
    )

    const pageScopedHost = createThemeScope({
      scopeId: "server:srv-page",
      packId: "festive-lights",
      mode: "dark",
    })
    view.rerender(
      <ThemePackProvider>
        <ThemeScopeProvider scope={pageScopedHost}>
          <SwipeRoot kind="page" open>
            <SwipePortal inline>
              <Dialog open>
                <DialogContent>
                  <DialogTitle>Dialog Inside Page Swipe</DialogTitle>
                </DialogContent>
              </Dialog>
            </SwipePortal>
          </SwipeRoot>
        </ThemeScopeProvider>
      </ThemePackProvider>,
    )

    const host = document.body.querySelector<HTMLDivElement>(
      `[${THEME_PORTAL_HOST_ATTR}="server:srv-page"]`,
    )
    expect(host?.contains(screen.getByText("Dialog Inside Page Swipe"))).toBe(true)
  })

  it("syncs --shell-active-sidebar-bg only on same polarity and clears it when light shell opts into dark", () => {
    function SeamHarness({
      shellMode,
      contentMode,
      sidebarBg,
    }: {
      shellMode: "light" | "dark"
      contentMode: "light" | "dark"
      sidebarBg: string
    }) {
      const shellRootRef = useRef<HTMLDivElement>(null)
      const surfaceRef = useRef<HTMLDivElement>(null)
      useSyncShellActiveSidebarSeam({
        shellRootRef,
        surfaceRef,
        active: shellMode === contentMode,
        revisionKey: `${shellMode}:${contentMode}:${sidebarBg}`,
      })
      return (
        <div ref={shellRootRef} data-testid="seam-shell-root">
          <div
            ref={surfaceRef}
            data-testid="seam-surface"
            style={{ ["--sidebar" as string]: sidebarBg }}
          />
        </div>
      )
    }

    const view = render(
      <SeamHarness shellMode="light" contentMode="light" sidebarBg="#faf6ee" />,
    )
    const root = screen.getByTestId("seam-shell-root")
    expect(root.style.getPropertyValue("--shell-active-sidebar-bg")).toBe("#faf6ee")

    view.rerender(
      <SeamHarness shellMode="light" contentMode="dark" sidebarBg="#0b0907" />,
    )
    expect(root.style.getPropertyValue("--shell-active-sidebar-bg")).toBe("")

    view.rerender(
      <SeamHarness shellMode="dark" contentMode="dark" sidebarBg="#0b0907" />,
    )
    expect(root.style.getPropertyValue("--shell-active-sidebar-bg")).toBe("#0b0907")
  })

  it("reuses verified sidebar seam cache during active view transitions and refreshes on cache invalidation", () => {
    function SeamCacheHarness({
      revisionKey,
      sidebarBg,
      edgeColor,
    }: {
      revisionKey: string
      sidebarBg: string
      edgeColor: string
    }) {
      const shellRootRef = useRef<HTMLDivElement>(null)
      const surfaceRef = useRef<HTMLDivElement>(null)
      useSyncShellActiveSidebarSeam({
        shellRootRef,
        surfaceRef,
        active: true,
        revisionKey,
      })
      return (
        <div ref={shellRootRef} data-testid="seam-cache-root">
          <div
            ref={surfaceRef}
            data-testid="seam-cache-surface"
            style={{
              ["--sidebar" as string]: sidebarBg,
              ["--shell-edge-color" as string]: edgeColor,
            }}
          />
        </div>
      )
    }

    invalidateThemeColorCache()
    const styleSpy = vi.spyOn(window, "getComputedStyle")
    const view = render(
      <SeamCacheHarness revisionKey="seam:light" sidebarBg="#faf6ee" edgeColor="#e2d9c8" />,
    )
    const root = screen.getByTestId("seam-cache-root")
    expect(root.style.getPropertyValue("--shell-active-sidebar-bg")).toBe("#faf6ee")
    expect(root.style.getPropertyValue("--shell-active-sidebar-edge")).toBe("#e2d9c8")

    view.rerender(
      <SeamCacheHarness revisionKey="seam:dark" sidebarBg="#0b0907" edgeColor="#1f1b18" />,
    )
    expect(root.style.getPropertyValue("--shell-active-sidebar-bg")).toBe("#0b0907")

    styleSpy.mockClear()
    holdThemeSwitchGuardForTransition(99)
    try {
      view.rerender(
        <SeamCacheHarness revisionKey="seam:light" sidebarBg="#faf6ee" edgeColor="#e2d9c8" />,
      )
      expect(styleSpy).not.toHaveBeenCalled()
      expect(root.style.getPropertyValue("--shell-active-sidebar-bg")).toBe("#faf6ee")
      expect(root.style.getPropertyValue("--shell-active-sidebar-edge")).toBe("#e2d9c8")

      invalidateThemeColorCache()
      view.rerender(
        <SeamCacheHarness revisionKey="seam:dark" sidebarBg="#0b0907" edgeColor="#1f1b18" />,
      )
      expect(styleSpy).toHaveBeenCalled()

      // Updating revisionKey updates vars in place without redundant removeProperty calls.
      const removeSpy = vi.spyOn(root.style, "removeProperty")
      view.rerender(
        <SeamCacheHarness revisionKey="seam:dark-2" sidebarBg="#0b0907" edgeColor="" />,
      )
      expect(removeSpy).toHaveBeenCalledWith("--shell-active-sidebar-edge")
      expect(removeSpy).not.toHaveBeenCalledWith("--shell-active-sidebar-bg")
      removeSpy.mockRestore()
      view.unmount()
    } finally {
      releaseThemeSwitchGuardForTransition(99)
      styleSpy.mockRestore()
    }
  })

  it("reuses the parent portal host when nested ThemeScopeProviders share the same scopeId", () => {
    const outerShell = createThemeScope({
      scopeId: "shell",
      packId: "technostalgia",
      mode: "dark",
    })
    const innerShell = createThemeScope({
      scopeId: "shell",
      packId: "technostalgia",
      mode: "dark",
    })

    const view = render(
      <ThemeScopeProvider scope={outerShell} mountPortalHost>
        <ThemeScopeProvider scope={innerShell} mountPortalHost>
          <Dialog open>
            <DialogContent>
              <DialogTitle>Nested Shell Portal Dialog</DialogTitle>
            </DialogContent>
          </Dialog>
        </ThemeScopeProvider>
      </ThemeScopeProvider>,
    )

    const hosts = document.body.querySelectorAll(`[${THEME_PORTAL_HOST_ATTR}="shell"]`)
    expect(hosts).toHaveLength(1)
    expect(hosts[0]?.contains(screen.getByText("Nested Shell Portal Dialog"))).toBe(true)
    view.unmount()
    expect(document.body.querySelectorAll(`[${THEME_PORTAL_HOST_ATTR}="shell"]`)).toHaveLength(0)
  })

  it("keeps one stable portal host updated in place across null <-> server:A <-> server:B without remounting Dialog children and wipes root host cleanly on null", () => {
    let mounts = 0
    let unmounts = 0
    function Probe({ label }: { label: string }) {
      useEffect(() => {
        mounts += 1
        return () => {
          unmounts += 1
        }
      }, [])
      return <span data-testid="stable-dialog-probe">{label}</span>
    }

    const shellScope = createThemeScope({
      scopeId: "shell",
      packId: "technostalgia",
      mode: "light",
      inlineStyle: { "--shell-token": "#111111" },
    })
    const serverA = createThemeScope({
      scopeId: "server:srv-a",
      packId: "festive-lights",
      mode: "dark",
      inlineStyle: { "--srv-a-token": "#aa0000" },
    })
    const serverB = createThemeScope({
      scopeId: "server:srv-b",
      packId: "ai-builders",
      mode: "light",
      inlineStyle: { "--srv-b-token": "#00bb00" },
    })

    const renderNested = (serverScope: ReturnType<typeof createThemeScope> | null) => (
      <ThemeScopeProvider scope={shellScope} mountPortalHost>
        <ThemeScopeProvider scope={serverScope} mountPortalHost>
          <Dialog open>
            <DialogContent>
              <DialogTitle>Stable Portal Dialog</DialogTitle>
              <Probe label={serverScope?.scopeId ?? "default"} />
            </DialogContent>
          </Dialog>
        </ThemeScopeProvider>
      </ThemeScopeProvider>
    )

    const view = render(renderNested(null))
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)
    expect(document.body.querySelectorAll(`[${THEME_PORTAL_HOST_ATTR}="shell"]`)).toHaveLength(1)
    const initialHost = screen.getByTestId("stable-dialog-probe").closest<HTMLDivElement>(
      `[${THEME_PORTAL_HOST_ATTR}]`,
    )
    expect(initialHost).not.toBeNull()
    expect(initialHost?.getAttribute(THEME_PORTAL_HOST_ATTR)).toBe("inherited")
    expect(initialHost?.getAttribute(THEME_PACK_ATTR)).toBe("technostalgia")
    expect(initialHost?.style.getPropertyValue("--shell-token")).toBe("#111111")

    view.rerender(renderNested(serverA))
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)
    expect(document.body.querySelectorAll(`[${THEME_PORTAL_HOST_ATTR}="shell"]`)).toHaveLength(1)
    expect(screen.getByTestId("stable-dialog-probe").closest(`[${THEME_PORTAL_HOST_ATTR}]`)).toBe(initialHost)
    expect(initialHost?.getAttribute(THEME_PORTAL_HOST_ATTR)).toBe("server:srv-a")
    expect(initialHost?.getAttribute(THEME_PACK_ATTR)).toBe("festive-lights")
    expect(initialHost?.style.getPropertyValue("--srv-a-token")).toBe("#aa0000")
    expect(initialHost?.style.getPropertyValue("--shell-token")).toBe("")

    view.rerender(renderNested(serverB))
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)
    expect(screen.getByTestId("stable-dialog-probe").closest(`[${THEME_PORTAL_HOST_ATTR}]`)).toBe(initialHost)
    expect(initialHost?.getAttribute(THEME_PORTAL_HOST_ATTR)).toBe("server:srv-b")
    expect(initialHost?.getAttribute(THEME_PACK_ATTR)).toBe("ai-builders")
    expect(initialHost?.style.getPropertyValue("--srv-b-token")).toBe("#00bb00")
    expect(initialHost?.style.getPropertyValue("--srv-a-token")).toBe("")

    view.rerender(renderNested(null))
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)
    expect(document.body.querySelectorAll(`[${THEME_PORTAL_HOST_ATTR}="shell"]`)).toHaveLength(1)
    expect(screen.getByTestId("stable-dialog-probe").closest(`[${THEME_PORTAL_HOST_ATTR}]`)).toBe(initialHost)
    expect(initialHost?.getAttribute(THEME_PORTAL_HOST_ATTR)).toBe("inherited")
    expect(initialHost?.getAttribute(THEME_PACK_ATTR)).toBe("technostalgia")
    expect(initialHost?.style.getPropertyValue("--shell-token")).toBe("#111111")
    expect(initialHost?.style.getPropertyValue("--srv-b-token")).toBe("")
    view.unmount()

    // Root ThemeScopeProvider (no parent scope) clears all theme attrs/classes/vars cleanly on null.
    mounts = 0
    unmounts = 0
    const rootView = render(
      <ThemeScopeProvider scope={serverA} mountPortalHost>
        <Dialog open>
          <DialogContent>
            <DialogTitle>Root Stable Dialog</DialogTitle>
            <Probe label="root" />
          </DialogContent>
        </Dialog>
      </ThemeScopeProvider>,
    )
    const rootHost = screen.getByTestId("stable-dialog-probe").closest<HTMLDivElement>(
      `[${THEME_PORTAL_HOST_ATTR}]`,
    )
    expect(rootHost?.getAttribute(THEME_PORTAL_HOST_ATTR)).toBe("server:srv-a")
    expect(rootHost?.style.getPropertyValue("--srv-a-token")).toBe("#aa0000")

    rootView.rerender(
      <ThemeScopeProvider scope={null} mountPortalHost>
        <Dialog open>
          <DialogContent>
            <DialogTitle>Root Stable Dialog</DialogTitle>
            <Probe label="root-null" />
          </DialogContent>
        </Dialog>
      </ThemeScopeProvider>,
    )
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)
    expect(screen.getByTestId("stable-dialog-probe").closest(`[${THEME_PORTAL_HOST_ATTR}]`)).toBe(rootHost)
    expect(rootHost?.getAttribute(THEME_PORTAL_HOST_ATTR)).toBe("inherited")
    expect(rootHost?.getAttribute(THEME_PACK_ATTR)).toBeNull()
    expect(rootHost?.getAttribute(THEME_SCOPE_MODE_ATTR)).toBeNull()
    expect(rootHost?.getAttribute("data-tn-mode")).toBeNull()
    expect(rootHost?.className).toBe("")
    expect(rootHost?.style.colorScheme).toBe("")
    expect(rootHost?.style.getPropertyValue("--srv-a-token")).toBe("")
    rootView.unmount()
  })
})

describe("dynamic DB partner theme packs", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("preserves valid dynamic slugs via resolveServerThemePackSlug and clamps invalid values", () => {
    expect(resolveServerThemePackSlug("tokyo-ai-lab")).toBe("tokyo-ai-lab")
    const cfgJson = JSON.stringify({ v: 1, pack: "tokyo-ai-lab", mode: "inherit" })
    expect(resolveServerThemePackSlug(cfgJson)).toBe("tokyo-ai-lab")
    expect(resolveServerThemePackSlug("default")).toBe("technostalgia")
    expect(resolveServerThemePackSlug(null)).toBe("technostalgia")
    expect(resolveServerThemePackSlug("not valid!")).toBe("technostalgia")
  })

  it("hydrates dynamic partner packs, mounts safe decorations, and strips immutable tokens", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          packs: [
            {
              id: "tokyo-scope-pack",
              label: "Tokyo Scope Pack",
              description: "Dynamic partner theme test",
              status: "active",
              sortOrder: 10,
              schemaVersion: 1,
              version: 1,
              updatedAt: "2026-12-30T00:00:00.000Z",
              config: {
                schemaVersion: 1,
                tokens: {
                  light: {
                    "--background": "#faf8f5",
                    "--primary": "#b83227",
                    "--destructive": "#00ff00",
                    "--inbox-unread": "#00ff00",
                  },
                  dark: {
                    "--background": "#111115",
                    "--primary": "#ff6b57",
                  },
                },
                swatch: {
                  light: {
                    background: "#faf8f5",
                    sidebar: "#f3efe7",
                    primary: "#b83227",
                    accent: "#3b82f6",
                    foreground: "#17161a",
                  },
                  dark: {
                    background: "#111115",
                    sidebar: "#0d0d11",
                    primary: "#ff6b57",
                    accent: "#60a5fa",
                    foreground: "#f4f1ec",
                  },
                },
                decoration: {
                  conversation: {
                    type: "diagonal-spectrum",
                    angleDeg: 135,
                    stopsLight: ["#b83227", "#3b82f6"],
                    stopsDark: ["#ff6b57", "#60a5fa"],
                    opacityLight: 0.2,
                    opacityDark: 0.24,
                    anchor: "bottom-right",
                  },
                },
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    )
    vi.stubGlobal("fetch", fetchMock)

    function DynamicServerHarness() {
      const serverScope = useServerThemeScope("srv-dyn", "tokyo-scope-pack")
      const decorations = useThemePackDecorations(serverScope?.packId)
      const ConvBackdrop = decorations?.conversationBackdrop
      return (
        <ThemeScopeProvider scope={serverScope}>
          <ScopeProbe />
          {ConvBackdrop && <ConvBackdrop mode={serverScope?.mode ?? "light"} />}
        </ThemeScopeProvider>
      )
    }

    const view = render(
      <ThemePackProvider>
        <DynamicServerHarness />
      </ThemePackProvider>,
    )

    expect(screen.getByTestId("scope-pack")).toHaveTextContent("tokyo-scope-pack")
    await waitFor(() => {
      const host = document.body.querySelector<HTMLDivElement>(
        `[${THEME_PORTAL_HOST_ATTR}="server:srv-dyn"]`,
      )
      expect(host?.style.getPropertyValue("--primary")).toBe("#b83227")
      expect(host?.style.getPropertyValue("--destructive")).toBe("")
      expect(host?.style.getPropertyValue("--inbox-unread")).toBe("")
      const decoEl = view.container.querySelector(
        '[data-theme-decoration="tokyo-scope-pack-conversation"]',
      )
      expect(decoEl).not.toBeNull()
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // accent-only and dark polarity degradation use the dynamic pack swatch primary
    const accentOnly = resolveServerThemeScope({
      serverId: "srv-dyn",
      serverThemeRaw: "tokyo-scope-pack",
      serverPolicy: "accent-only",
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    expect(accentOnly.degradedToAccentOnly).toBe(true)
    expect(accentOnly.sourcePackId).toBe("tokyo-scope-pack")
    expect(accentOnly.inlineStyle?.["--primary"]).toBe(
      derivePaletteTokens({ accent: "#b83227" }, "light")["--primary"],
    )

    const darkDegraded = resolveServerThemeScope({
      serverId: "srv-dyn",
      serverThemeRaw: JSON.stringify({ v: 1, pack: "tokyo-scope-pack", mode: "dark" }),
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    expect(darkDegraded.degradedToAccentOnly).toBe(true)
    expect(darkDegraded.mode).toBe("light")

    view.unmount()
  })

  it("preloads dynamic partner pack slugs without fetching built-in default", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("Not found", { status: 404 }),
    )
    vi.stubGlobal("fetch", fetchMock)

    function PreloadProbe() {
      usePreloadServerThemePacks([null, "technostalgia", "preload-missing-pack"])
      return <div data-testid="preload-probe" />
    }

    const view = render(<PreloadProbe />)
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/public/theme-packs?pack=preload-missing-pack",
      { method: "GET", headers: { Accept: "application/json" } },
    )
    view.unmount()
  })
})
