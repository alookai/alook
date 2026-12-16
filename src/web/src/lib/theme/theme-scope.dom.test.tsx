import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, render, screen, waitFor } from "@/test/react-dom-harness"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { SwipePortal, SwipeRoot } from "@/components/ui/swipe-container"
import { THEME_PACK_ATTR } from "./registry"
import {
  DEFAULT_THEME_PACK_BODY_CLASS,
  getLoadedThemePackBodyClass,
  getLoadedThemePackDecorations,
  isThemePackLoaded,
} from "./theme-styles"
import { THEME_PORTAL_HOST_ATTR, THEME_SCOPE_MODE_ATTR } from "./pack-contract"
import { ThemePackProvider, useScopedThemeHost } from "./theme-context"
import {
  ThemeScopeProvider,
  createThemeScope,
  resolveServerThemeScope,
  setServerThemeModeOverride,
  setServerThemeOptOut,
  useServerThemeScope,
  useThemeScope,
} from "./theme-scope"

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
    expect(isThemePackLoaded("shipmas")).toBe(false)

    const serverScope = resolveServerThemeScope({
      serverId: "srv-1",
      serverThemeRaw: JSON.stringify({
        v: 1,
        pack: "shipmas",
        mode: "dark",
        tokens: { dark: { accent: "#f2b84b", radiusScale: "sharp" } },
      }),
      shellPackId: "technostalgia",
      shellMode: "light",
    })

    const view = render(
      <ThemePackProvider>
        <ThemeScopeProvider scope={serverScope}>
          <ScopeProbe />
          <Dialog open>
            <DialogContent>
              <DialogTitle>Shipmas Server Settings</DialogTitle>
            </DialogContent>
          </Dialog>
        </ThemeScopeProvider>
      </ThemePackProvider>,
    )

    expect(screen.getByTestId("scope-id")).toHaveTextContent("server:srv-1")
    expect(screen.getByTestId("scope-pack")).toHaveTextContent("shipmas")
    expect(screen.getByTestId("scope-mode")).toHaveTextContent("dark")
    expect(screen.getByTestId("scope-dark")).toHaveTextContent("true")

    const host = document.body.querySelector<HTMLDivElement>(
      `[${THEME_PORTAL_HOST_ATTR}="server:srv-1"]`,
    )
    expect(host).not.toBeNull()
    expect(host?.parentElement).toBe(document.body)
    expect(host?.getAttribute(THEME_PACK_ATTR)).toBe("shipmas")
    expect(host?.getAttribute(THEME_SCOPE_MODE_ATTR)).toBe("dark")
    await waitFor(() => {
      expect(isThemePackLoaded("shipmas")).toBe(true)
      expect(host?.classList.contains(getLoadedThemePackBodyClass("shipmas"))).toBe(true)
    })
    expect(getLoadedThemePackDecorations("shipmas")?.sidebarBackdrop).toBeDefined()
    expect(getLoadedThemePackDecorations("shipmas")?.sidebarFooter).toBeDefined()
    expect(getLoadedThemePackDecorations("shipmas")?.mainBackdrop).toBeDefined()
    expect(getLoadedThemePackDecorations("shipmas")?.inviteBackdrop).toBeDefined()
    expect(host?.classList.contains(DEFAULT_THEME_PACK_BODY_CLASS)).toBe(false)
    expect(host?.style.getPropertyValue("--primary")).toBe("#f2b84b")
    expect(host?.style.getPropertyValue("--radius")).toBe("0.375rem")
    expect(host?.style.getPropertyValue("--background")).toBe("")

    const dialogTitle = screen.getByText("Shipmas Server Settings")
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
      packId: "shipmas",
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

  it("prioritizes user per-server mode override on multi-mode packs and pins single-mode packs", () => {
    const base = resolveServerThemeScope({
      serverId: "srv-2",
      serverThemeRaw: JSON.stringify({ v: 1, pack: "technostalgia", mode: "dark" }),
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    expect(base.mode).toBe("dark")

    const overridden = resolveServerThemeScope({
      serverId: "srv-2",
      serverThemeRaw: JSON.stringify({ v: 1, pack: "technostalgia", mode: "dark" }),
      userModeOverride: "light",
      shellPackId: "technostalgia",
      shellMode: "dark",
    })
    expect(overridden.mode).toBe("light")

    const singleModePinned = resolveServerThemeScope({
      serverId: "srv-shipmas",
      serverThemeRaw: "shipmas",
      userModeOverride: "light",
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    expect(singleModePinned.packId).toBe("shipmas")
    expect(singleModePinned.mode).toBe("dark")

    const aiBuildersPinned = resolveServerThemeScope({
      serverId: "srv-ai-builders",
      serverThemeRaw: "ai-builders",
      userModeOverride: "light",
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    expect(aiBuildersPinned.packId).toBe("ai-builders")
    expect(aiBuildersPinned.mode).toBe("dark")

    setServerThemeModeOverride("srv-2", "light")
    expect(localStorage.getItem("alook-server-theme-mode-overrides")).toContain("\"srv-2\":\"light\"")
    setServerThemeModeOverride("srv-2", "inherit")
    expect(localStorage.getItem("alook-server-theme-mode-overrides")).toBeNull()
  })

  it("falls back to the user's personal shell theme when opted out per server", () => {
    const optedOut = resolveServerThemeScope({
      serverId: "srv-shipmas",
      serverThemeRaw: "shipmas",
      userOptedOut: true,
      shellPackId: "technostalgia",
      shellMode: "light",
    })
    expect(optedOut.packId).toBe("technostalgia")
    expect(optedOut.mode).toBe("light")
    expect(optedOut.inlineStyle).toBeUndefined()

    setServerThemeOptOut("srv-shipmas", true)
    expect(localStorage.getItem("alook-server-theme-opt-outs")).toBe(JSON.stringify({ "srv-shipmas": true }))
    setServerThemeOptOut("srv-shipmas", false)
    expect(localStorage.getItem("alook-server-theme-opt-outs")).toBeNull()
  })

  it("returns null from useServerThemeScope when a server inherits the shell theme and keeps page SwipePortal dialogs scoped", () => {
    function ServerScopeProbe({ themeRaw }: { themeRaw: string | null }) {
      const serverScope = useServerThemeScope("srv-default", themeRaw)
      return (
        <span data-testid="resolved-server-scope">
          {serverScope ? `${serverScope.packId}:${serverScope.mode}` : "none"}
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
        <ServerScopeProbe themeRaw="shipmas" />
      </ThemePackProvider>,
    )
    expect(screen.getByTestId("resolved-server-scope")).toHaveTextContent("shipmas:dark")

    const pageScopedHost = createThemeScope({
      scopeId: "server:srv-page",
      packId: "shipmas",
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
})
