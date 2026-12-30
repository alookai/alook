import React, { useEffect, useState } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import userEvent from "@testing-library/user-event"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { canStartSwipe } from "@/components/ui/swipe-gesture-policy"
import { fireEvent, mockElementGeometry, screen, waitFor } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { tid } from "@/lib/community/testids"
import { THEME_PORTAL_HOST_ATTR } from "@/lib/theme/pack-contract"
import { registerPartnerThemePacks } from "@/lib/theme/pack-registry-runtime"
import { resetPersonalAppearanceCacheForTest } from "@/lib/theme/personal-appearance"
import { updatePersonalAppearance } from "@/lib/theme/personal-appearance-compiler"
import { ThemeScopeProvider, createThemeScope, useServerThemeScope } from "@/lib/theme/theme-scope"
import { useServerSettingsEditor } from "./server-settings-editor"
import { ServerSettings } from "./server-settings"
import type { SettingsSection } from "./settings-types"

vi.mock("@/hooks/community/use-server-panels", () => ({
  useInvites: () => ({
    invites: [],
    loading: false,
    isFetching: false,
    data: [],
    failed: false,
    refreshFailed: false,
    observed: true,
    isCurrentRead: () => true,
    refetch: vi.fn(),
  }),
  useServerBans: () => ({
    bans: [],
    loading: false,
    isFetching: false,
    failed: false,
    refreshFailed: false,
    observed: true,
    isCurrentRead: () => true,
    refetch: vi.fn(),
  }),
}))

vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({ bots: [], isPending: false, isError: false, refetch: vi.fn() }),
}))

vi.mock("@/hooks/community/use-notification-settings", () => ({
  resolveServerNotificationDisplayLevel: (level?: string) => level ?? "All messages",
  useBotNotificationSetting: () => ({ data: { level: null }, isPending: false, isError: false }),
  useSetBotNotificationSetting: () => ({ mutate: vi.fn(), isPending: false }),
}))

vi.mock("@/hooks/community/use-server-preferences", () => ({
  useServerMyPreferences: () => ({
    data: { allowBotInPrivateWithoutOwner: false, unattendedPrivateChannels: [] },
    isLoading: false,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useUpdateServerMyPreferences: () => ({ mutate: vi.fn(), isPending: false }),
  useServerPrivacyMutation: () => ({
    updatePrivacy: vi.fn(),
    isServerPending: () => false,
    pendingServerIds: new Set<string>(),
    getPendingBotIds: () => new Set<string>(),
  }),
}))

function SettingsHarness({
  isAdmin,
  initialSection,
  serverTheme = null,
  onUpdateTheme = vi.fn(),
}: {
  isAdmin: boolean
  initialSection: SettingsSection
  serverTheme?: string | null
  onUpdateTheme?: (theme: string | null) => void
}) {
  const [section, setSection] = useState<SettingsSection>(initialSection)
  const editor = useServerSettingsEditor({
    serverId: "srv-theme-1",
    name: "Festive Studio",
    desc: "",
    open: true,
    onSave: vi.fn(),
  })

  return (
    <ServerSettings
      section={section}
      setSection={setSection}
      onClose={vi.fn()}
      guardClose={false}
      serverId="srv-theme-1"
      serverName="Festive Studio"
      serverTheme={serverTheme}
      isAdmin={isAdmin}
      isOwner={isAdmin}
      myRole={isAdmin ? "owner" : "member"}
      currentUserId="u-1"
      onUpdateTheme={onUpdateTheme}
      members={[]}
      editor={editor}
      captureSaveFeedback={() => () => {}}
    />
  )
}

const SAMPLE_DYNAMIC_PARTNER_PACKS = [
  { id: "ai-builders", label: "AI Builders" },
  { id: "ai-agents-berlin", label: "AI Agents Berlin" },
  { id: "sf-build-night", label: "SF Build Night" },
].map(({ id, label }, idx) => ({
  id,
  label,
  description: `${label} partner theme.`,
  status: "active" as const,
  sortOrder: 20 + idx * 10,
  schemaVersion: 1 as const,
  version: 1,
  updatedAt: "2026-12-30T00:00:00.000Z",
  config: {
    schemaVersion: 1 as const,
    tokens: {
      light: {
        "--background": "#faf8f5",
        "--foreground": "#17161a",
        "--primary": "#2563eb",
        "--primary-foreground": "#ffffff",
      },
      dark: {
        "--background": "#111115",
        "--foreground": "#f4f1ec",
        "--primary": "#60a5fa",
        "--primary-foreground": "#111115",
      },
    },
    swatch: {
      light: {
        background: "#faf8f5",
        sidebar: "#f3efe7",
        primary: "#2563eb",
        accent: "#3b82f6",
        foreground: "#17161a",
      },
      dark: {
        background: "#111115",
        sidebar: "#0d0d11",
        primary: "#60a5fa",
        accent: "#93c5fd",
        foreground: "#f4f1ec",
      },
    },
  },
}))

describe("ServerSettings theme & personal appearance", () => {
  beforeEach(() => {
    window.localStorage.clear()
    resetPersonalAppearanceCacheForTest()
    registerPartnerThemePacks(SAMPLE_DYNAMIC_PARTNER_PACKS)
  })

  it("lets admins switch to Overview -> Theme and select Seasonal or Partner packs", async () => {
    const user = userEvent.setup()
    const onUpdateTheme = vi.fn()
    renderCommunity(
      <SettingsHarness
        isAdmin
        initialSection="overview"
        serverTheme={null}
        onUpdateTheme={onUpdateTheme}
      />,
    )

    expect(screen.queryByTestId(tid.settingsTab("theme"))).toBeNull()
    expect(screen.getByTestId(tid.settingsTab("overview"))).toBeInTheDocument()
    expect(screen.getByTestId(tid.settingsTab("appearance"))).toBeInTheDocument()

    const overviewThemeTab = screen.getByRole("tab", { name: /^Theme$/i })
    const overviewTabList = overviewThemeTab.closest('[role="tablist"]')!
    expect(overviewTabList).not.toHaveClass("w-full")
    expect(overviewTabList).not.toHaveClass("grid-cols-2")
    expect(overviewTabList.closest('[data-slot="tabs-list-scroll"]')).not.toBeNull()
    await user.click(overviewThemeTab)
    expect(screen.getByTestId(tid.serverThemePartnerToggle).parentElement).not.toHaveClass("border-t")

    const previewSlider = screen.getByTestId(tid.serverThemePreviewHandle)
    expect(previewSlider).toHaveAttribute("role", "slider")
    expect(previewSlider).toHaveAttribute("aria-valuenow", "50")

    const previewFrame = document.querySelector<HTMLElement>('[data-slot="server-theme-split-preview"]')!
    expect(previewFrame).toHaveAttribute("data-base-ui-swipe-ignore", "")
    expect(previewFrame).toHaveAttribute("data-swipe-ignore", "")
    expect(previewFrame.querySelector('[data-preview-pane="light"]')?.getAttribute("data-alook-theme")).toBe("technostalgia")
    expect(previewFrame.querySelector('[data-preview-pane="light"]')?.getAttribute("data-theme-mode")).toBe("light")
    expect(previewFrame.querySelector('[data-preview-pane="dark"]')?.getAttribute("data-theme-mode")).toBe("dark")
    const lightSidebar = previewFrame.querySelector<HTMLElement>('[data-preview-pane="light"]')?.children[1]
    const channelRows = Array.from(lightSidebar?.children ?? [])
    expect(channelRows.map((row) => row.firstElementChild?.tagName)).toEqual(["SPAN", "SPAN", "SPAN"])
    expect(channelRows.map((row) => row.firstElementChild?.textContent)).toEqual([
      "# general",
      "# design",
      "# releases",
    ])

    fireEvent.keyDown(previewSlider, { key: "ArrowRight" })
    expect(previewSlider).toHaveAttribute("aria-valuenow", "55")
    fireEvent.keyDown(previewSlider, { key: "Home" })
    expect(previewSlider).toHaveAttribute("aria-valuenow", "10")
    fireEvent.keyDown(previewSlider, { key: "End" })
    expect(previewSlider).toHaveAttribute("aria-valuenow", "90")

    vi.spyOn(previewFrame, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 0,
      width: 400,
      height: 164,
      right: 500,
      bottom: 164,
      x: 100,
      y: 0,
      toJSON: () => ({}),
    })
    fireEvent.pointerDown(previewFrame, { clientX: 220, pointerId: 1 })
    expect(previewSlider).toHaveAttribute("aria-valuenow", "30")
    fireEvent.pointerMove(previewFrame, { clientX: 380, pointerId: 1 })
    expect(previewSlider).toHaveAttribute("aria-valuenow", "70")
    fireEvent.pointerUp(previewFrame, { pointerId: 1 })

    const defaultOption = screen.getByRole("radio", { name: /^Default$/i })
    const studioOption = screen.getByRole("radio", { name: /^Studio$/i })
    const forestOption = screen.getByRole("radio", { name: /^Forest$/i })
    const terminalOption = screen.getByRole("radio", { name: /^Terminal$/i })
    const nordicOption = screen.getByRole("radio", { name: /^Nordic$/i })
    const terracottaOption = screen.getByRole("radio", { name: /^Terracotta$/i })
    expect(defaultOption).toHaveClass("stagger-fade")
    expect(studioOption).toHaveClass("stagger-fade")
    expect(defaultOption).toHaveAttribute("aria-checked", "true")
    expect(defaultOption.style.getPropertyValue("--orb-light")).toBe("#3d67a8")
    expect(defaultOption.style.getPropertyValue("--orb-dark")).toBe("#5b7cff")
    expect(studioOption.style.getPropertyValue("--orb-light")).toBe("#27272a")
    expect(studioOption.style.getPropertyValue("--orb-dark")).toBe("#e4e4e7")
    expect(defaultOption.querySelector('[style*="--swatch-bg"]')).toBeNull()
    for (const opt of [studioOption, forestOption, terminalOption, nordicOption, terracottaOption]) {
      expect(opt).toHaveAttribute("aria-checked", "false")
      expect(opt.style.getPropertyValue("--orb-light")).toMatch(/^#[0-9a-f]{6}$/)
      expect(opt.style.getPropertyValue("--orb-dark")).toMatch(/^#[0-9a-f]{6}$/)
    }
    expect(screen.queryByText(/Follows each member/i)).toBeNull()
    expect(screen.queryByText(/Members keep their own rail/i)).toBeNull()

    const seasonalToggle = screen.getByTestId(tid.serverThemeSeasonalToggle)
    expect(seasonalToggle).toHaveTextContent("Seasonal")
    expect(seasonalToggle).toHaveAttribute("aria-expanded", "false")
    const partnerToggle = screen.getByTestId(tid.serverThemePartnerToggle)
    expect(partnerToggle).toHaveTextContent("Partner")
    expect(partnerToggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByRole("radio", { name: /^Festive Lights$/i })).toBeNull()
    expect(screen.queryByRole("radio", { name: /^AI Builders$/i })).toBeNull()

    await user.click(defaultOption)
    expect(onUpdateTheme).not.toHaveBeenCalled()

    fireEvent.pointerEnter(studioOption)
    fireEvent.focus(studioOption)
    await user.click(studioOption)
    expect(onUpdateTheme).toHaveBeenCalledWith("studio")

    await user.click(seasonalToggle)
    expect(seasonalToggle).toHaveAttribute("aria-expanded", "true")
    const festiveLightsOption = screen.getByRole("radio", { name: /^Festive Lights$/i })
    expect(festiveLightsOption).toHaveClass("stagger-fade")
    expect(festiveLightsOption).toHaveAttribute("aria-checked", "false")
    expect(festiveLightsOption.querySelector('[style*="--swatch-bg"]')).not.toBeNull()

    await user.click(festiveLightsOption)
    expect(onUpdateTheme).toHaveBeenCalledWith("festive-lights")

    await user.click(seasonalToggle)
    expect(seasonalToggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByRole("radio", { name: /^Festive Lights$/i })).toBeNull()

    await user.click(partnerToggle)
    expect(partnerToggle).toHaveAttribute("aria-expanded", "true")

    const aiBuildersOption = screen.getByRole("radio", { name: /^AI Builders$/i })
    const berlinOption = screen.getByRole("radio", { name: /^AI Agents Berlin$/i })
    const sfOption = screen.getByRole("radio", { name: /^SF Build Night$/i })
    for (const opt of [aiBuildersOption, berlinOption, sfOption]) {
      expect(opt).toHaveClass("stagger-fade")
      expect(opt).toHaveAttribute("aria-checked", "false")
      expect(opt.querySelector('[style*="--swatch-bg"]')).not.toBeNull()
    }

    await user.click(aiBuildersOption)
    expect(onUpdateTheme).toHaveBeenCalledWith("ai-builders")

    await user.click(berlinOption)
    expect(onUpdateTheme).toHaveBeenCalledWith("ai-agents-berlin")

    await user.click(sfOption)
    expect(onUpdateTheme).toHaveBeenCalledWith("sf-build-night")

    await user.click(partnerToggle)
    expect(partnerToggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByRole("radio", { name: /^AI Builders$/i })).toBeNull()
  })

  it("auto-expands Partner when serverTheme switches to a partner pack and stays collapsible", async () => {
    const user = userEvent.setup()
    const onUpdateTheme = vi.fn()
    const view = renderCommunity(
      <SettingsHarness
        isAdmin
        initialSection="overview"
        serverTheme={null}
        onUpdateTheme={onUpdateTheme}
      />,
    )

    await user.click(screen.getByRole("tab", { name: /^Theme$/i }))
    expect(screen.getByTestId(tid.serverThemePartnerToggle)).toHaveAttribute("aria-expanded", "false")

    view.rerender(
      <SettingsHarness
        isAdmin
        initialSection="overview"
        serverTheme="ai-builders"
        onUpdateTheme={onUpdateTheme}
      />,
    )
    expect(screen.getByTestId(tid.serverThemePartnerToggle)).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByRole("radio", { name: /^AI Builders$/i })).toHaveAttribute("aria-checked", "true")

    await user.click(screen.getByTestId(tid.serverThemePartnerToggle))
    expect(screen.getByTestId(tid.serverThemePartnerToggle)).toHaveAttribute("aria-expanded", "false")

    view.rerender(
      <SettingsHarness
        isAdmin
        initialSection="overview"
        serverTheme="forest"
        onUpdateTheme={onUpdateTheme}
      />,
    )
    const previewFrame = document.querySelector<HTMLElement>('[data-slot="server-theme-split-preview"]')!
    expect(previewFrame.querySelector('[data-preview-pane="light"]')?.getAttribute("data-alook-theme")).toBe("forest")
    expect(previewFrame.querySelector('[data-preview-pane="dark"]')?.getAttribute("data-alook-theme")).toBe("forest")
    expect(screen.getByRole("radio", { name: /^Forest$/i })).toHaveAttribute("aria-checked", "true")
    view.unmount()
  })

  it("lets admins reset Festive Lights back to null (Default) inside Overview -> Theme", async () => {
    const user = userEvent.setup()
    const onUpdateTheme = vi.fn()
    renderCommunity(
      <SettingsHarness
        isAdmin
        initialSection="overview"
        serverTheme="festive-lights"
        onUpdateTheme={onUpdateTheme}
      />,
    )

    await user.click(screen.getByRole("tab", { name: /^Theme$/i }))

    const previewFrame = document.querySelector<HTMLElement>('[data-slot="server-theme-split-preview"]')!
    expect(
      previewFrame.querySelector('[data-preview-pane="light"]')?.getAttribute("data-alook-theme"),
    ).toBe("festive-lights")
    expect(
      previewFrame.querySelector('[data-preview-pane="dark"]')?.getAttribute("data-alook-theme"),
    ).toBe("festive-lights")

    expect(screen.getByTestId(tid.serverThemeSeasonalToggle)).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId(tid.serverThemePartnerToggle)).toHaveAttribute("aria-expanded", "false")
    const defaultOption = screen.getByRole("radio", { name: /^Default$/i })
    const festiveOption = screen.getByRole("radio", { name: /^Festive Lights$/i })
    expect(festiveOption).toHaveAttribute("aria-checked", "true")

    await user.click(defaultOption)
    expect(onUpdateTheme).toHaveBeenCalledWith(null)
  })

  it("hides Overview from non-admin members and shows dark opt-in only when a server forces dark mode", async () => {
    const user = userEvent.setup()
    const forcedDarkFestive = JSON.stringify({ v: 1, pack: "festive-lights", mode: "dark" })
    const view = renderCommunity(
      <SettingsHarness
        isAdmin={false}
        initialSection="appearance"
        serverTheme="festive-lights"
      />,
    )

    // Native dual-mode Festive Lights works in Light mode without requiring a dark opt-in switch.
    expect(screen.queryByTestId(tid.settingsTab("overview"))).toBeNull()
    expect(screen.queryByTestId(tid.settingsTab("theme"))).toBeNull()
    expect(screen.getByTestId(tid.settingsTab("appearance"))).toBeInTheDocument()
    expect(screen.queryByTestId(tid.serverThemeDarkOptIn)).toBeNull()
    expect(view.container.textContent).toContain("Festive Studio uses the Festive Lights theme.")
    expect(
      screen.getAllByText("Festive Studio").some(
        (el) => el.className.includes("font-medium") && el.className.includes("text-foreground"),
      ),
    ).toBe(true)
    expect(screen.getByText("Festive Lights")).toHaveClass("font-medium", "text-foreground")

    view.unmount()
    const darkView = renderCommunity(
      <SettingsHarness
        isAdmin={false}
        initialSection="appearance"
        serverTheme={forcedDarkFestive}
      />,
    )

    const toggle = screen.getByRole("switch", { name: /Show this server's custom theme/i })
    expect(toggle).toHaveAttribute("aria-checked", "true")
    expect(darkView.container.textContent).toContain(
      "Using your light background with Festive Lights's accent colors.",
    )
    expect(darkView.container.textContent).toContain("Festive Studio uses the Festive Lights theme.")

    const darkOptIn = screen.getByTestId(tid.serverThemeDarkOptIn)
    expect(darkOptIn).toHaveAttribute("aria-checked", "false")

    await user.click(darkOptIn)
    expect(darkOptIn).toHaveAttribute("aria-checked", "true")
    expect(window.localStorage.getItem("alook-server-theme-mode-overrides")).toBe(
      JSON.stringify({ "srv-theme-1": "dark" }),
    )
    expect(darkView.container.textContent).toContain(
      "Viewing Festive Studio in Festive Lights's full dark theme while keeping your light sidebar and account bar.",
    )

    await user.click(darkOptIn)
    expect(darkOptIn).toHaveAttribute("aria-checked", "false")
    expect(window.localStorage.getItem("alook-server-theme-mode-overrides")).toBeNull()

    await user.click(toggle)
    expect(toggle).toHaveAttribute("aria-checked", "false")
    expect(window.localStorage.getItem("alook-server-theme-opt-outs")).toBe(JSON.stringify({ "srv-theme-1": true }))
    expect(screen.getByText(/Custom theme hidden — viewing/i)).toBeInTheDocument()
    expect(screen.queryByTestId(tid.serverThemeDarkOptIn)).toBeNull()

    await user.click(toggle)
    expect(toggle).toHaveAttribute("aria-checked", "true")
    expect(window.localStorage.getItem("alook-server-theme-opt-outs")).toBeNull()
    expect(screen.getByTestId(tid.serverThemeDarkOptIn)).toBeInTheDocument()
  })

  it("ignores previously stored global personal-only and accent-only policies at runtime so per-server opt-out is never locked out", async () => {
    const user = userEvent.setup()
    updatePersonalAppearance({ serverPolicy: "personal-only" })
    const view = renderCommunity(
      <SettingsHarness
        isAdmin={false}
        initialSection="appearance"
        serverTheme="festive-lights"
      />,
    )
    const toggle = screen.getByRole("switch", { name: /Show this server's custom theme/i })
    expect(toggle).not.toHaveAttribute("aria-disabled", "true")
    expect(toggle).toHaveAttribute("aria-checked", "true")
    expect(screen.queryByText(/Global Personal only mode is active/i)).toBeNull()
    expect(screen.queryByText(/Switch it in User Settings/i)).toBeNull()

    await user.click(toggle)
    expect(toggle).toHaveAttribute("aria-checked", "false")
    expect(window.localStorage.getItem("alook-server-theme-opt-outs")).toBe(JSON.stringify({ "srv-theme-1": true }))

    view.unmount()
    window.localStorage.removeItem("alook-server-theme-opt-outs")
    updatePersonalAppearance({ serverPolicy: "accent-only" })
    renderCommunity(
      <SettingsHarness
        isAdmin={false}
        initialSection="appearance"
        serverTheme="festive-lights"
      />,
    )
    expect(screen.getByRole("switch", { name: /Show this server's custom theme/i })).not.toHaveAttribute("aria-disabled", "true")
    expect(screen.getByRole("switch", { name: /Show this server's custom theme/i })).toHaveAttribute("aria-checked", "true")
    expect(screen.queryByText(/Global Accent only mode is active/i)).toBeNull()
  })

  it("keeps ServerSettings Dialog mounted on Overview -> Theme across Default <-> Festive Lights and opt-out transitions", async () => {
    const user = userEvent.setup()
    let dialogBodyMounts = 0
    let dialogBodyUnmounts = 0

    function MountCounter() {
      useEffect(() => {
        dialogBodyMounts += 1
        return () => {
          dialogBodyUnmounts += 1
        }
      }, [])
      return <span data-testid="server-settings-mount-probe" />
    }

    const shellScope = createThemeScope({
      scopeId: "shell",
      packId: "technostalgia",
      mode: "light",
    })

    function DialogScopedHarness() {
      const [serverTheme, setServerTheme] = useState<string | null>(null)
      const serverScope = useServerThemeScope("srv-theme-1", serverTheme)
      return (
        <ThemeScopeProvider scope={shellScope} mountPortalHost>
          <ThemeScopeProvider scope={serverScope} mountPortalHost>
            <Dialog open>
              <DialogContent>
                <DialogTitle className="sr-only">Server Settings</DialogTitle>
                <MountCounter />
                <SettingsHarness
                  isAdmin
                  initialSection="overview"
                  serverTheme={serverTheme}
                  onUpdateTheme={setServerTheme}
                />
              </DialogContent>
            </Dialog>
          </ThemeScopeProvider>
        </ThemeScopeProvider>
      )
    }

    const view = renderCommunity(<DialogScopedHarness />)
    expect(dialogBodyMounts).toBe(1)
    expect(dialogBodyUnmounts).toBe(0)

    const initialHost = screen.getByTestId("server-settings-mount-probe").closest<HTMLDivElement>(
      `[${THEME_PORTAL_HOST_ATTR}]`,
    )
    expect(initialHost?.getAttribute(THEME_PORTAL_HOST_ATTR)).toBe("inherited")

    // Switch to Overview -> Theme and toggle Default -> Festive Lights -> Default without resetting overviewTab.
    await user.click(screen.getByRole("tab", { name: /^Theme$/i }))
    expect(screen.getByRole("tab", { name: /^Theme$/i })).toHaveAttribute("aria-selected", "true")

    await user.click(screen.getByTestId(tid.serverThemeSeasonalToggle))
    await user.click(screen.getByRole("radio", { name: /^Festive Lights$/i }))
    expect(dialogBodyMounts).toBe(1)
    expect(dialogBodyUnmounts).toBe(0)
    expect(screen.getByRole("tab", { name: /^Theme$/i })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByTestId(tid.serverThemePreviewHandle)).toBeInTheDocument()
    expect(screen.getByTestId("server-settings-mount-probe").closest(`[${THEME_PORTAL_HOST_ATTR}]`)).toBe(initialHost)
    expect(initialHost?.getAttribute(THEME_PORTAL_HOST_ATTR)).toBe("server:srv-theme-1")

    await user.click(screen.getByRole("radio", { name: /^Default$/i }))
    expect(dialogBodyMounts).toBe(1)
    expect(dialogBodyUnmounts).toBe(0)
    expect(screen.getByRole("tab", { name: /^Theme$/i })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByTestId(tid.serverThemePreviewHandle)).toBeInTheDocument()
    expect(initialHost?.getAttribute(THEME_PORTAL_HOST_ATTR)).toBe("inherited")

    // Re-enable Festive Lights, open Appearance, and toggle opt-out without remounting.
    await user.click(screen.getByRole("radio", { name: /^Festive Lights$/i }))
    expect(initialHost?.getAttribute(THEME_PORTAL_HOST_ATTR)).toBe("server:srv-theme-1")
    await user.click(screen.getByTestId(tid.settingsTab("appearance")))
    const optOutSwitch = screen.getByRole("switch", { name: /Show this server's custom theme/i })
    expect(optOutSwitch).toHaveAttribute("aria-checked", "true")

    await user.click(optOutSwitch)
    expect(dialogBodyMounts).toBe(1)
    expect(dialogBodyUnmounts).toBe(0)
    expect(initialHost?.getAttribute(THEME_PORTAL_HOST_ATTR)).toBe("inherited")
    expect(screen.getByRole("switch", { name: /Show this server's custom theme/i })).toHaveAttribute("aria-checked", "false")

    view.unmount()
  })

  it("lets mobile touch drags on the preview pane outside the slider update split without triggering Dialog SwipeViewport dismissal", async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const origMatchMedia = window.matchMedia
    window.matchMedia = vi.fn((query: string) => ({
      matches: query === "(max-width: 639px)",
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })) as unknown as typeof window.matchMedia

    const view = renderCommunity(
      <Dialog open onOpenChange={onOpenChange}>
        <DialogContent showCloseButton={false}>
          <DialogTitle className="sr-only">Server Settings</DialogTitle>
          <SettingsHarness isAdmin initialSection="overview" serverTheme="festive-lights" />
        </DialogContent>
      </Dialog>,
    )

    try {
      await user.click(screen.getByRole("tab", { name: /^Theme$/i }))

      const viewport = document.querySelector<HTMLElement>('[data-swipe-viewport="overlay"]')!
      const popup = document.querySelector<HTMLElement>('[data-slot="dialog-content"]')!
      const previewFrame = document.querySelector<HTMLElement>('[data-slot="server-theme-split-preview"]')!
      const lightPane = previewFrame.querySelector<HTMLElement>('[data-preview-pane="light"]')!
      const darkPane = previewFrame.querySelector<HTMLElement>('[data-preview-pane="dark"]')!
      const slider = screen.getByTestId(tid.serverThemePreviewHandle)

      expect(previewFrame).toHaveAttribute("data-base-ui-swipe-ignore", "")
      expect(previewFrame).toHaveAttribute("data-swipe-ignore", "")
      for (const target of [previewFrame, lightPane, darkPane, slider]) {
        expect(
          canStartSwipe({
            target,
            root: viewport,
            x: 60,
            y: 220,
            enabled: true,
            kind: "overlay",
            pointerType: "touch",
          }),
        ).toBe(false)
      }

      const restorePopup = mockElementGeometry(popup, {
        width: 390,
        height: 844,
        offsetWidth: 390,
        offsetHeight: 844,
        clientWidth: 390,
        clientHeight: 844,
      })
      const restoreFrame = mockElementGeometry(previewFrame, {
        left: 20,
        right: 370,
        top: 160,
        bottom: 312,
        width: 350,
        height: 152,
      })

      const dispatchTouchPointer = (
        target: Element,
        type: "pointerdown" | "pointermove" | "pointerup",
        x: number,
        buttons: number,
      ) => {
        const event = new Event(type, { bubbles: true, cancelable: true })
        Object.defineProperties(event, {
          pointerType: { value: "touch" },
          pointerId: { value: 1 },
          isPrimary: { value: true },
          clientX: { value: x },
          clientY: { value: 210 },
          button: { value: 0 },
          buttons: { value: buttons },
        })
        fireEvent(target, event)
      }
      const dispatchTouch = (
        target: Element,
        type: "touchstart" | "touchmove" | "touchend",
        x: number,
      ) => {
        const point = { clientX: x, clientY: 210, identifier: 1, target }
        const event = new Event(type, { bubbles: true, cancelable: true })
        Object.defineProperties(event, {
          touches: { value: type === "touchend" ? [] : [point] },
          changedTouches: { value: [point] },
        })
        fireEvent(target, event)
      }

      try {
        dispatchTouchPointer(lightPane, "pointerdown", 90, 1)
        dispatchTouch(lightPane, "touchstart", 90)
        expect(slider).toHaveAttribute("aria-valuenow", "20")

        dispatchTouchPointer(lightPane, "pointermove", 300, 1)
        dispatchTouch(lightPane, "touchmove", 300)
        expect(slider).toHaveAttribute("aria-valuenow", "80")
        expect(popup).not.toHaveAttribute("data-swiping")

        dispatchTouchPointer(lightPane, "pointerup", 300, 0)
        dispatchTouch(lightPane, "touchend", 300)
        expect(popup).toHaveAttribute("data-open")
        expect(popup).not.toHaveAttribute("data-swiping")
        expect(onOpenChange).not.toHaveBeenCalled()
      } finally {
        restoreFrame()
        restorePopup()
      }
    } finally {
      view.unmount()
      window.matchMedia = origMatchMedia
    }
  })

  it("shows default Alook theme notice when server has no custom theme", () => {
    const view = renderCommunity(
      <SettingsHarness isAdmin={false} initialSection="appearance" serverTheme={null} />,
    )
    expect(
      screen.getByText(/currently uses the default Alook theme\. If an admin sets a custom/i),
    ).toBeInTheDocument()
    view.unmount()
  })

  it("lazy-fetches DB partner themes, dedupes built-ins, filters archived, and updates split preview", async () => {
    const user = userEvent.setup()
    const onUpdateTheme = vi.fn()
    const samplePack = {
      id: "tokyo-picker-pack",
      label: "Tokyo Picker Lab",
      description: "Live DB partner theme",
      status: "active" as const,
      sortOrder: 10,
      schemaVersion: 1 as const,
      version: 1,
      updatedAt: "2026-12-30T00:00:00.000Z",
      config: {
        schemaVersion: 1 as const,
        tokens: {
          light: {
            "--background": "#faf8f5",
            "--foreground": "#17161a",
            "--primary": "#b83227",
            "--surface-selected": "#f2dfda",
          },
          dark: {
            "--background": "#111115",
            "--foreground": "#f4f1ec",
            "--primary": "#ff6b57",
            "--surface-selected": "#2e1f22",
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
      },
    }
    const archivedInactivePack = {
      ...samplePack,
      id: "archived-hidden-pack",
      label: "Archived Hidden",
      status: "archived" as const,
    }
    const archivedActivePack = {
      ...samplePack,
      id: "archived-active-pack",
      label: "Archived Active",
      status: "archived" as const,
    }
    const duplicateBuiltinPack = {
      ...samplePack,
      id: "festive-lights",
      label: "Duplicate Festive",
      status: "active" as const,
    }

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          packs: [samplePack, archivedInactivePack, archivedActivePack, duplicateBuiltinPack],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    )
    vi.stubGlobal("fetch", fetchMock)

    try {
      const view = renderCommunity(
        <SettingsHarness
          isAdmin
          initialSection="overview"
          serverTheme="archived-active-pack"
          onUpdateTheme={onUpdateTheme}
        />,
      )

      await user.click(screen.getByRole("tab", { name: /^Theme$/i }))
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/public/theme-packs",
          expect.objectContaining({ method: "GET" }),
        )
        expect(screen.getByRole("radio", { name: /^Tokyo Picker Lab$/i })).toBeVisible()
      })

      expect(screen.getByRole("radio", { name: /^Archived Active$/i })).toHaveAttribute(
        "aria-checked",
        "true",
      )
      expect(screen.queryByRole("radio", { name: /^Archived Hidden$/i })).toBeNull()
      expect(screen.queryByRole("radio", { name: /^Duplicate Festive$/i })).toBeNull()

      const previewFrame = document.querySelector<HTMLElement>(
        '[data-slot="server-theme-split-preview"]',
      )!
      const lightPane = previewFrame.querySelector<HTMLElement>('[data-preview-pane="light"]')!
      const darkPane = previewFrame.querySelector<HTMLElement>('[data-preview-pane="dark"]')!
      expect(lightPane.style.getPropertyValue("--primary")).toBe("#b83227")
      expect(darkPane.style.getPropertyValue("--primary")).toBe("#ff6b57")
      expect(lightPane.querySelector("[data-channel-tree-row]")).toBeNull()

      await user.click(screen.getByRole("radio", { name: /^Tokyo Picker Lab$/i }))
      expect(onUpdateTheme).toHaveBeenCalledWith("tokyo-picker-pack")
      view.unmount()

      // Personal appearance shows the dynamic DB partner pack's human label
      registerPartnerThemePacks([samplePack])
      const appearanceView = renderCommunity(
        <SettingsHarness
          isAdmin={false}
          initialSection="appearance"
          serverTheme="tokyo-picker-pack"
        />,
      )
      expect(appearanceView.container.textContent).toContain("Festive Studio uses the Tokyo Picker Lab theme.")
      expect(screen.getByText("Tokyo Picker Lab")).toHaveClass("font-medium", "text-foreground")
      appearanceView.unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("falls back silently to built-in partner themes when catalog returns HTTP 503", async () => {
    const user = userEvent.setup()
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("Unavailable", { status: 503 }))
    vi.stubGlobal("fetch", fetchMock)

    try {
      const view = renderCommunity(
        <SettingsHarness
          isAdmin
          initialSection="overview"
          serverTheme="festive-lights"
          onUpdateTheme={vi.fn()}
        />,
      )
      await user.click(screen.getByRole("tab", { name: /^Theme$/i }))
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1)
      })
      expect(screen.getByRole("radio", { name: /^Festive Lights$/i })).toBeVisible()
      view.unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("falls back silently to built-in themes when catalog fetch rejects", async () => {
    const user = userEvent.setup()
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("network down"))
    vi.stubGlobal("fetch", fetchMock)

    try {
      const view = renderCommunity(
        <SettingsHarness
          isAdmin
          initialSection="overview"
          serverTheme="studio"
          onUpdateTheme={vi.fn()}
        />,
      )
      await user.click(screen.getByRole("tab", { name: /^Theme$/i }))
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1)
      })
      expect(screen.getByRole("radio", { name: /^Studio$/i })).toHaveAttribute("aria-checked", "true")
      view.unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
