import React, { useState } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import userEvent from "@testing-library/user-event"
import { screen } from "@/test/react-dom-harness"
import { renderCommunity } from "@/test/community-owner-harness"
import { tid } from "@/lib/community/testids"
import { resetPersonalAppearanceCacheForTest } from "@/lib/theme/personal-appearance"
import { updatePersonalAppearance } from "@/lib/theme/personal-appearance-compiler"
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
    name: "Shipmas HQ",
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
      serverName="Shipmas HQ"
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

describe("ServerSettings theme & personal appearance", () => {
  beforeEach(() => {
    window.localStorage.clear()
    resetPersonalAppearanceCacheForTest()
  })

  it("lets admins switch to Overview -> Theme and select Shipmas", async () => {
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

    await user.click(screen.getByRole("tab", { name: /^Theme$/i }))

    const defaultOption = screen.getByRole("radio", { name: /Default/i })
    const shipmasOption = screen.getByRole("radio", { name: /Shipmas/i })
    const aiBuildersOption = screen.getByRole("radio", { name: /AI Builders/i })
    expect(defaultOption).toHaveClass("stagger-fade")
    expect(shipmasOption).toHaveClass("stagger-fade")
    expect(aiBuildersOption).toHaveClass("stagger-fade")
    expect(defaultOption).toHaveAttribute("aria-checked", "true")
    expect(shipmasOption).toHaveAttribute("aria-checked", "false")
    expect(aiBuildersOption).toHaveAttribute("aria-checked", "false")

    await user.click(aiBuildersOption)
    expect(onUpdateTheme).toHaveBeenCalledWith("ai-builders")

    await user.click(shipmasOption)
    expect(onUpdateTheme).toHaveBeenCalledWith("shipmas")
  })

  it("lets admins reset Shipmas back to null (Default) inside Overview -> Theme", async () => {
    const user = userEvent.setup()
    const onUpdateTheme = vi.fn()
    renderCommunity(
      <SettingsHarness
        isAdmin
        initialSection="overview"
        serverTheme="shipmas"
        onUpdateTheme={onUpdateTheme}
      />,
    )

    await user.click(screen.getByRole("tab", { name: /^Theme$/i }))

    const defaultOption = screen.getByRole("radio", { name: /Default/i })
    const shipmasOption = screen.getByRole("radio", { name: /Shipmas/i })
    expect(shipmasOption).toHaveAttribute("aria-checked", "true")

    await user.click(defaultOption)
    expect(onUpdateTheme).toHaveBeenCalledWith(null)
  })

  it("hides Overview from non-admin members and lets them opt out per server under Personal -> Appearance", async () => {
    const user = userEvent.setup()
    renderCommunity(
      <SettingsHarness
        isAdmin={false}
        initialSection="appearance"
        serverTheme="shipmas"
      />,
    )

    expect(screen.queryByTestId(tid.settingsTab("overview"))).toBeNull()
    expect(screen.queryByTestId(tid.settingsTab("theme"))).toBeNull()
    expect(screen.getByTestId(tid.settingsTab("appearance"))).toBeInTheDocument()

    const toggle = screen.getByRole("switch", { name: /Show this server's custom theme/i })
    expect(toggle).toHaveAttribute("aria-checked", "true")
    expect(screen.getByText(/Light-safe accent active — keeps your light canvas with Shipmas accents/i)).toBeInTheDocument()

    const darkOptIn = screen.getByTestId(tid.serverThemeDarkOptIn)
    expect(darkOptIn).toHaveAttribute("aria-checked", "false")

    await user.click(darkOptIn)
    expect(darkOptIn).toHaveAttribute("aria-checked", "true")
    expect(window.localStorage.getItem("alook-server-theme-mode-overrides")).toBe(
      JSON.stringify({ "srv-theme-1": "dark" }),
    )
    expect(screen.getByText(/Viewing Shipmas HQ in Shipmas's full dark theme/i)).toBeInTheDocument()

    await user.click(darkOptIn)
    expect(darkOptIn).toHaveAttribute("aria-checked", "false")
    expect(window.localStorage.getItem("alook-server-theme-mode-overrides")).toBeNull()

    await user.click(toggle)
    expect(toggle).toHaveAttribute("aria-checked", "false")
    expect(window.localStorage.getItem("alook-server-theme-opt-outs")).toBe(JSON.stringify({ "srv-theme-1": true }))
    expect(screen.getByText(/Custom theme hidden for you/i)).toBeInTheDocument()
    expect(screen.queryByTestId(tid.serverThemeDarkOptIn)).toBeNull()

    await user.click(toggle)
    expect(toggle).toHaveAttribute("aria-checked", "true")
    expect(window.localStorage.getItem("alook-server-theme-opt-outs")).toBeNull()
    expect(screen.getByTestId(tid.serverThemeDarkOptIn)).toBeInTheDocument()
  })

  it("reflects global personal-only and accent-only server-theme policies in Personal -> Appearance", () => {
    updatePersonalAppearance({ serverPolicy: "personal-only" })
    const view = renderCommunity(
      <SettingsHarness
        isAdmin={false}
        initialSection="appearance"
        serverTheme="shipmas"
      />,
    )
    const toggle = screen.getByRole("switch", { name: /Show this server's custom theme/i })
    expect(toggle).toHaveAttribute("aria-disabled", "true")
    expect(toggle).toHaveAttribute("aria-checked", "false")
    expect(screen.queryByTestId(tid.serverThemeDarkOptIn)).toBeNull()
    expect(screen.getByText(/Global Personal only mode is active/i)).toBeInTheDocument()

    view.unmount()
    updatePersonalAppearance({ serverPolicy: "accent-only" })
    renderCommunity(
      <SettingsHarness
        isAdmin={false}
        initialSection="appearance"
        serverTheme="shipmas"
      />,
    )
    expect(screen.getByRole("switch", { name: /Show this server's custom theme/i })).not.toHaveAttribute("aria-disabled", "true")
    expect(screen.queryByTestId(tid.serverThemeDarkOptIn)).toBeNull()
    expect(screen.getByText(/Global Accent only mode is active/i)).toBeInTheDocument()
  })
})
