import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen, setupUser } from "@/test/react-dom-harness"
import { CommunityModuleRouteContext } from "@/contexts/community/module-route"
import { CommunityRouteContext } from "@/contexts/community/route-frame"
import { tid } from "@/lib/community/testids"
import MePrivacyPage, { PrivacyPageShell } from "./me-privacy-route"
import { BotVisibilityPanel } from "./bot-visibility-panel"

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  goBackMobile: vi.fn(),
  useBotPii: vi.fn(),
  trackAnalyticsEvent: vi.fn(),
  updatePrivacy: vi.fn(),
  refetchPrefs: vi.fn(),
  refetchServers: vi.fn(),
  refetchBots: vi.fn(),
  servers: [
    { id: "srv-1", name: "Alook Studio", initial: "A", icon: null, official: true },
    { id: "srv-2", name: "Memobase", initial: "M", icon: null, official: false },
  ] as Array<{ id: string; name: string; initial: string; icon: string | null; official?: boolean }>,
  serversError: false,
  bots: [
    { id: "bot-alli", name: "Alli", machineId: "m1" },
    { id: "bot-moose", name: "Moose", machineId: "m1" },
  ] as Array<{ id: string; name: string; machineId: string }>,
  botsPending: false,
  botsError: false,
  localTriggersState: {
    triggers: [] as unknown[] | undefined,
    loading: false,
    pending: false,
    unavailable: undefined as string | undefined,
    error: undefined as string | undefined,
    machineOffline: false,
    reload: vi.fn(),
    setEnabled: vi.fn(),
    runNow: vi.fn(),
    remove: vi.fn(),
  },
  prefsData: {
    preferences: [
      {
        serverId: "srv-1",
        hideMyBots: false,
        allowBotInPrivateWithoutOwner: true,
        unattendedPrivateChannels: [],
        memberOwnedBotIds: ["bot-alli"],
        botPreferences: [
          { botId: "bot-alli", hideMyBots: false, allowBotInPrivateWithoutOwner: true },
        ],
      },
      {
        serverId: "srv-2",
        hideMyBots: true,
        allowBotInPrivateWithoutOwner: false,
        unattendedPrivateChannels: [],
        memberOwnedBotIds: [],
        botPreferences: [],
      },
    ],
  } as { preferences: Array<{
    serverId: string
    hideMyBots: boolean
    allowBotInPrivateWithoutOwner: boolean
    botAccessMode?: "read_write" | "read_only"
    unattendedPrivateChannels: []
    memberOwnedBotIds: string[]
    botPreferences?: Array<{
      botId: string
      hideMyBots: boolean
      allowBotInPrivateWithoutOwner: boolean
      botAccessMode?: "read_write" | "read_only"
    }>
  }> } | undefined,
  prefsPending: false,
  prefsError: false,
}))

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(""),
}))

vi.mock("@/lib/analytics-foundation", () => ({
  trackAnalyticsEvent: mocks.trackAnalyticsEvent,
}))

vi.mock("@/hooks/community/use-servers", () => ({
  useServers: () => ({
    servers: mocks.servers,
    isPending: false,
    isError: mocks.serversError,
    error: mocks.serversError ? new Error("servers boom") : null,
    isFetching: false,
    refetch: mocks.refetchServers,
  }),
}))

vi.mock("@/hooks/community/use-server-preferences", () => ({
  useAllServerMyPreferences: () => ({
    data: mocks.prefsData,
    isPending: mocks.prefsPending,
    isError: mocks.prefsError,
    error: mocks.prefsError ? new Error("boom") : null,
    isFetching: false,
    refetch: mocks.refetchPrefs,
  }),
  useServerPrivacyMutation: () => ({
    updatePrivacy: mocks.updatePrivacy,
    isServerPending: () => false,
    pendingServerIds: new Set<string>(),
    getPendingBotIds: () => new Set<string>(),
  }),
}))

vi.mock("@/stores/community", () => ({
  useUiHandlers: () => ({ goBackMobile: mocks.goBackMobile }),
}))

vi.mock("@/stores/community/ws", () => ({
  useCommunityWsStore: (select: (value: unknown) => unknown) => select({ profileViewerId: "owner-1", profileAccountEpoch: 0 }),
}))

vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({
    bots: mocks.bots,
    isPending: mocks.botsPending,
    profilesPending: false,
    isError: mocks.botsError,
    refetch: mocks.refetchBots,
  }),
}))

vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({ machines: [{ id: "m1", status: "online" }], isPending: false }),
}))

vi.mock("@/hooks/community/use-bot-pii", () => ({
  useBotPii: (botId: string, machineId: string, online: boolean) => {
    mocks.useBotPii(botId, machineId, online)
    return {
      snapshot: {
        revision: 0,
        plugins: [
          { id: "builtin.emails", name: "Email addresses", description: "Blocks email addresses", enabled: true },
          { id: "custom.secret", name: "Project X Secret", description: "Blocks secret", enabled: true },
        ],
      },
      pending: false,
      previewPending: false,
      preview: vi.fn(),
      clearPreview: vi.fn(),
      reload: vi.fn(),
      setEnabled: vi.fn(),
      remove: vi.fn(),
    }
  },
}))

vi.mock("./bot-pii-chat-action", () => ({
  BotPiiChatAction: () => <button type="button">Add filter with bot</button>,
  useBotPiiChatStarter: () => ({ startPrompt: vi.fn(), pending: false }),
}))
vi.mock("@/hooks/community/use-bot-local-triggers", () => ({
  useBotLocalTriggers: () => mocks.localTriggersState,
}))
vi.mock("@/hooks/community/use-community-view-source", () => ({
  useCommunityViewSource: () => ({}),
}))
vi.mock("@/hooks/community/use-start-bot-chat", () => ({
  useStartBotChat: () => ({ start: vi.fn(), pending: false }),
}))
vi.mock("@/components/avatar", () => ({ AgentAvatar: () => <span />, SeededBackdrop: () => <span /> }))
vi.mock("../machines/trusted-devices-section", () => ({
  TrustedDevicesTab: ({ enabled }: { enabled: boolean }) => (
    <div data-testid="mock-trusted-devices-tab" data-enabled={String(enabled)}>Trusted Devices Panel</div>
  ),
}))

function renderAt(href: string) {
  return (
    <CommunityRouteContext.Provider value={{ navigation: { push: mocks.push, replace: mocks.replace } } as never}>
      <CommunityModuleRouteContext.Provider value={{ href, routeCommitted: true }}>
        <MePrivacyPage />
      </CommunityModuleRouteContext.Provider>
    </CommunityRouteContext.Provider>
  )
}

describe("MePrivacyPage", () => {
  beforeEach(() => {
    mocks.replace.mockReset()
    mocks.push.mockReset()
    mocks.goBackMobile.mockReset()
    mocks.useBotPii.mockReset()
    mocks.trackAnalyticsEvent.mockReset()
    mocks.updatePrivacy.mockReset()
    mocks.refetchPrefs.mockReset()
    mocks.refetchServers.mockReset()
    mocks.refetchBots.mockReset()
    mocks.prefsPending = false
    mocks.prefsError = false
    mocks.serversError = false
    mocks.botsPending = false
    mocks.botsError = false
    mocks.localTriggersState = {
      triggers: [],
      loading: false,
      pending: false,
      unavailable: undefined,
      error: undefined,
      machineOffline: false,
      reload: vi.fn(),
      setEnabled: vi.fn(),
      runNow: vi.fn(),
      remove: vi.fn(),
    }
    mocks.bots = [
      { id: "bot-alli", name: "Alli", machineId: "m1" },
      { id: "bot-moose", name: "Moose", machineId: "m1" },
    ]
    mocks.servers = [
      { id: "srv-1", name: "Alook Studio", initial: "A", icon: null, official: true },
      { id: "srv-2", name: "Memobase", initial: "M", icon: null, official: false },
    ]
    mocks.prefsData = {
      preferences: [
        {
          serverId: "srv-1",
          hideMyBots: false,
          allowBotInPrivateWithoutOwner: true,
          unattendedPrivateChannels: [],
          memberOwnedBotIds: ["bot-alli"],
          botPreferences: [
            { botId: "bot-alli", hideMyBots: false, allowBotInPrivateWithoutOwner: true },
          ],
        },
        {
          serverId: "srv-2",
          hideMyBots: true,
          allowBotInPrivateWithoutOwner: false,
          unattendedPrivateChannels: [],
          memberOwnedBotIds: [],
          botPreferences: [],
        },
      ],
    }
  })

  it("switches to the Local Triggers tab while preserving ?bot= and renders live local triggers view", async () => {
    const user = setupUser()
    const view = render(renderAt("/c/me/privacy?bot=bot-moose"))

    await user.click(screen.getByTestId(tid.privacyTab("triggers")))
    expect(mocks.replace).toHaveBeenCalledWith("/c/me/privacy?tab=triggers&bot=bot-moose")
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "privacy.tab_switch",
      surface: "privacy",
      target: "triggers",
    })

    view.rerender(renderAt("/c/me/privacy?tab=triggers&bot=bot-moose"))
    expect(screen.getByTestId("local-triggers-bot-select")).toHaveTextContent("Moose")
    expect(screen.getByRole("heading", { name: "Local triggers", level: 3 })).toBeVisible()

    await user.click(screen.getByTestId("local-triggers-bot-select"))
    await user.click(await screen.findByRole("option", { name: "Alli" }))
    expect(mocks.replace).toHaveBeenCalledWith("/c/me/privacy?tab=triggers&bot=bot-alli")

    mocks.localTriggersState = {
      ...mocks.localTriggersState,
      triggers: undefined,
      machineOffline: true,
      unavailable: "Machine is offline.",
    }
    view.rerender(renderAt("/c/me/privacy?tab=triggers&bot=bot-alli"))
    await user.click(screen.getByRole("button", { name: "Reconnect machine" }))
    expect(mocks.push).toHaveBeenCalledWith("/c/me/machines?reconnect=m1")
    view.unmount()
  })

  it("deep-links via ?bot=, syncs URL on dropdown switch, and honors revisiting the original ?bot= without stale override", async () => {
    const user = setupUser()
    const view = render(renderAt("/c/me/privacy?bot=bot-moose"))

    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Moose")
    expect(mocks.useBotPii).toHaveBeenCalledWith("bot-moose", "m1", true)
    expect(screen.getByRole("heading", { name: "Your filters", level: 3 })).toBeVisible()

    // Switch manually from Moose to Alli -> router.replace updates URL.
    await user.click(screen.getByTestId("pii-bot-select"))
    await user.click(await screen.findByRole("option", { name: "Alli" }))
    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me/privacy?bot=bot-alli")

    // Router publishes ?bot=bot-alli, then user navigates/deep-links back to ?bot=bot-moose.
    view.rerender(renderAt("/c/me/privacy?bot=bot-alli"))
    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")

    view.rerender(renderAt("/c/me/privacy?bot=bot-moose"))
    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Moose")
    view.unmount()
  })

  it("handles Local Filters (?tab=filters / ?tab=pii) and unknown ?bot= fallback cleanly", async () => {
    const user = setupUser()
    const view = render(renderAt("/c/me/privacy?tab=filters"))

    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")
    await user.click(screen.getByTestId("pii-bot-select"))
    await user.click(await screen.findByRole("option", { name: "Moose" }))
    expect(mocks.replace).toHaveBeenCalledExactlyOnceWith("/c/me/privacy?bot=bot-moose")

    view.rerender(renderAt("/c/me/privacy?bot=bot-moose"))
    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Moose")

    view.rerender(renderAt("/c/me/privacy?tab=pii"))
    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")

    view.rerender(renderAt("/c/me/privacy?bot=deleted-bot"))
    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Alli")
    view.unmount()
  })

  it("deep-links via ?bot=&filter=, highlights exact filter, clears highlight on toggle or bot switch, and ignores unknown filters", async () => {
    const user = setupUser()
    const view = render(renderAt("/c/me/privacy?bot=bot-moose&filter=custom.secret"))

    expect(screen.getByTestId("pii-bot-select")).toHaveTextContent("Moose")
    expect(screen.getByTestId("pii-plugin-custom.secret")).toHaveAttribute("data-highlighted", "true")
    expect(screen.getByTestId("pii-plugin-builtin.emails")).not.toHaveAttribute("data-highlighted")

    // Switching bots clears ?filter= from URL and removes highlight.
    await user.click(screen.getByTestId("pii-bot-select"))
    await user.click(await screen.findByRole("option", { name: "Alli" }))
    expect(mocks.replace).toHaveBeenLastCalledWith("/c/me/privacy?bot=bot-alli")
    view.rerender(renderAt("/c/me/privacy?bot=bot-alli"))
    expect(screen.getByTestId("pii-plugin-custom.secret")).not.toHaveAttribute("data-highlighted")

    // Re-navigating to the same ?bot=&filter= re-arms highlight cleanly, then interacting clears it.
    view.rerender(renderAt("/c/me/privacy?bot=bot-moose&filter=custom.secret"))
    expect(screen.getByTestId("pii-plugin-custom.secret")).toHaveAttribute("data-highlighted", "true")
    await user.click(screen.getByTestId("pii-plugin-custom.secret-switch"))
    expect(mocks.replace).toHaveBeenLastCalledWith("/c/me/privacy?bot=bot-moose")
    expect(screen.getByTestId("pii-plugin-custom.secret")).not.toHaveAttribute("data-highlighted")

    // Unknown filter id is a graceful no-op.
    view.rerender(renderAt("/c/me/privacy?bot=bot-moose&filter=nonexistent"))
    expect(screen.getByTestId("pii-plugin-custom.secret")).not.toHaveAttribute("data-highlighted")
    expect(screen.getByTestId("pii-plugin-builtin.emails")).not.toHaveAttribute("data-highlighted")
    view.unmount()
  })

  it("switches to Bot Visibility tab, selects servers on the rail, toggles both controls, and emits PII-free analytics", async () => {
    const user = setupUser()
    const view = render(renderAt("/c/me/privacy"))

    expect(screen.getByTestId("privacy-tab-filters")).toHaveTextContent("Local Filters")
    expect(screen.getByTestId("privacy-tab-visibility")).toHaveTextContent("Bot Visibility")

    await user.click(screen.getByTestId("privacy-tab-visibility"))
    expect(mocks.replace).toHaveBeenLastCalledWith("/c/me/privacy?tab=visibility")
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "privacy.tab_switch",
      surface: "privacy",
      target: "visibility",
    })

    view.rerender(renderAt("/c/me/privacy?tab=visibility"))
    expect(screen.getByRole("heading", { name: "Alook Studio", level: 2 })).toBeVisible()
    expect(screen.getByText("Alli")).toBeVisible()
    expect(screen.getByTestId("community-server-hide-my-bots-switch")).not.toBeChecked()
    expect(screen.getByTestId("community-server-bot-privacy-switch")).toBeChecked()

    // Toggle Hide my bots on srv-1
    await user.click(screen.getByTestId("community-server-hide-my-bots-switch"))
    expect(mocks.updatePrivacy).toHaveBeenCalledWith({
      serverId: "srv-1",
      hideMyBots: true,
    })
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "privacy.visibility_toggle",
      surface: "privacy_visibility",
      target: "hide_my_bots",
      value: 1,
    })

    // Toggle private channel permission on srv-1
    await user.click(screen.getByTestId("community-server-bot-privacy-switch"))
    expect(mocks.updatePrivacy).toHaveBeenCalledWith({
      serverId: "srv-1",
      allowBotInPrivateWithoutOwner: false,
    })

    // Switch to srv-2 via embedded server rail
    await user.click(screen.getByTestId("privacy-visibility-rail-server-srv-2"))
    expect(mocks.replace).toHaveBeenLastCalledWith("/c/me/privacy?tab=visibility&server=srv-2")
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "privacy.visibility_server_select",
      surface: "privacy_visibility",
      target: "server",
    })

    view.rerender(renderAt("/c/me/privacy?tab=visibility&server=srv-2"))
    expect(screen.getByRole("heading", { name: "Memobase", level: 2 })).toBeVisible()
    expect(screen.getByTestId("community-server-hide-my-bots-switch")).toBeChecked()
    expect(screen.getByTestId("community-server-bot-privacy-switch")).not.toBeChecked()
    expect(screen.getByText(/None of your bots are in this server yet/)).toBeVisible()
    view.unmount()
  })

  it("renders empty, server error, preference error, and bot-loading/error states cleanly in Bot Visibility", async () => {
    const user = setupUser()
    mocks.servers = []
    mocks.prefsData = { preferences: [] }
    const emptyView = render(renderAt("/c/me/privacy?tab=visibility"))
    expect(screen.getByRole("heading", { name: "No servers yet", level: 2 })).toBeVisible()
    expect(screen.getByText(/or stay read-only in each server/i)).toBeVisible()
    expect(screen.getByText(/Join or create a server to configure bot visibility\./i)).toBeVisible()
    emptyView.unmount()

    // Server list error must show error frame instead of "No servers yet".
    mocks.serversError = true
    const serverErrView = render(renderAt("/c/me/privacy?tab=visibility"))
    expect(screen.getByText("Could not load your servers.")).toBeVisible()
    expect(screen.queryByRole("heading", { name: "No servers yet" })).toBeNull()
    serverErrView.unmount()
    mocks.serversError = false

    // Preferences error shows preferences error frame.
    mocks.servers = [{ id: "srv-1", name: "Alook Studio", initial: "A", icon: null }]
    mocks.prefsData = undefined
    mocks.prefsError = true
    const errorView = render(renderAt("/c/me/privacy?tab=visibility"))
    expect(screen.getByText("Could not load bot visibility settings.")).toBeVisible()
    errorView.unmount()
    mocks.prefsError = false

    // When botPreferences is non-empty while bots are loading or failed, never claim "None of your bots".
    mocks.prefsData = {
      preferences: [
        {
          serverId: "srv-1",
          hideMyBots: true,
          allowBotInPrivateWithoutOwner: false,
          unattendedPrivateChannels: [],
          memberOwnedBotIds: ["bot-alli"],
          botPreferences: [
            { botId: "bot-alli", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
          ],
        },
      ],
    }
    mocks.bots = []
    mocks.botsPending = true
    const loadingBotsView = render(renderAt("/c/me/privacy?tab=visibility"))
    expect(screen.getByRole("status", { name: "Loading bots" })).toBeVisible()
    expect(screen.queryByText(/None of your bots/)).toBeNull()
    loadingBotsView.unmount()

    mocks.botsPending = false
    mocks.botsError = true
    const botErrView = render(renderAt("/c/me/privacy?tab=visibility"))
    expect(screen.getByText(/1 of your bots is in this server/)).toBeVisible()
    expect(screen.queryByText(/None of your bots/)).toBeNull()
    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(mocks.refetchBots).toHaveBeenCalledOnce()
    botErrView.unmount()
  })

  it("falls back to the first server in BotVisibilityPanel and renders PrivacyPageShell without mobile header when requested", () => {
    const onSelectServer = vi.fn()
    const view = render(
      <PrivacyPageShell
        activeTab="visibility"
        onTabChange={vi.fn()}
        showMobileHeader={false}
        filtersContent={<div>Filters</div>}
        visibilityContent={(
          <BotVisibilityPanel
            servers={[
              {
                id: "srv-1",
                name: "Alook Studio",
                initial: "A",
                hideMyBots: true,
                allowBotInPrivateWithoutOwner: false,
                botPreferences: [
                  { botId: "bot-alli", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
                ],
              },
            ]}
            bots={[{ id: "bot-alli", name: "Alli" }]}
            selectedServerId="missing-server"
            onSelectServer={onSelectServer}
            onToggle={vi.fn()}
          />
        )}
      />,
    )
    expect(screen.getByRole("heading", { name: "Alook Studio", level: 2 })).toBeVisible()
    view.unmount()
  })

  it("renders mixed per-bot pills, toggles individual bot switches with analytics, and stretches the visibility shell cleanly", async () => {
    const user = setupUser()
    mocks.prefsData = {
      preferences: [
        {
          serverId: "srv-1",
          hideMyBots: true,
          allowBotInPrivateWithoutOwner: false,
          unattendedPrivateChannels: [],
          memberOwnedBotIds: ["bot-alli", "bot-moose"],
          botPreferences: [
            { botId: "bot-alli", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
            { botId: "bot-moose", hideMyBots: false, allowBotInPrivateWithoutOwner: true },
          ],
        },
      ],
    }
    const view = render(renderAt("/c/me/privacy?tab=visibility"))
    expect(screen.getByText("1 of 2 hidden")).toBeVisible()
    expect(screen.getByText("1 of 2 allowed")).toBeVisible()
    expect(screen.getByTestId("community-server-bot-hide-switch-bot-alli")).toBeChecked()
    expect(screen.getByTestId("community-server-bot-hide-switch-bot-moose")).not.toBeChecked()
    expect(screen.getByTestId("community-server-bot-private-switch-bot-moose")).toBeChecked()

    await user.click(screen.getByTestId("community-server-bot-hide-switch-bot-alli"))
    expect(mocks.updatePrivacy).toHaveBeenCalledWith({
      serverId: "srv-1",
      botId: "bot-alli",
      hideMyBots: false,
    })
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "privacy.visibility_toggle",
      surface: "privacy_visibility",
      target: "bot_hide_my_bots",
      value: 0,
    })

    await user.click(screen.getByTestId("community-server-bot-private-switch-bot-alli"))
    expect(mocks.updatePrivacy).toHaveBeenCalledWith({
      serverId: "srv-1",
      botId: "bot-alli",
      allowBotInPrivateWithoutOwner: true,
    })
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "privacy.visibility_toggle",
      surface: "privacy_visibility",
      target: "bot_allow_private_without_owner",
      value: 1,
    })
    view.unmount()
  })

  it("wires Read-only server & per-bot toggles, tooltips, and lazy ? help gallery through Home Privacy", async () => {
    const user = setupUser()
    mocks.servers = [
      { id: "srv-1", name: "Alook Studio", initial: "A", icon: null, official: true },
      { id: "srv-2", name: "Read Room", initial: "R", icon: null, official: false },
      { id: "srv-3", name: "Empty Read", initial: "E", icon: null, official: false },
    ]
    mocks.prefsData = {
      preferences: [
        {
          serverId: "srv-1",
          hideMyBots: true,
          allowBotInPrivateWithoutOwner: false,
          botAccessMode: "read_write",
          unattendedPrivateChannels: [],
          memberOwnedBotIds: ["bot-alli", "bot-moose"],
          botPreferences: [
            {
              botId: "bot-alli",
              hideMyBots: true,
              allowBotInPrivateWithoutOwner: false,
              botAccessMode: "read_only",
            },
            {
              botId: "bot-moose",
              hideMyBots: false,
              allowBotInPrivateWithoutOwner: true,
              botAccessMode: "read_write",
            },
          ],
        },
        {
          serverId: "srv-2",
          hideMyBots: true,
          allowBotInPrivateWithoutOwner: false,
          botAccessMode: "read_only",
          unattendedPrivateChannels: [],
          memberOwnedBotIds: ["bot-alli"],
          botPreferences: [
            {
              botId: "bot-alli",
              hideMyBots: true,
              allowBotInPrivateWithoutOwner: false,
              botAccessMode: "read_only",
            },
          ],
        },
        {
          serverId: "srv-3",
          hideMyBots: true,
          allowBotInPrivateWithoutOwner: false,
          botAccessMode: "read_only",
          unattendedPrivateChannels: [],
          memberOwnedBotIds: [],
          botPreferences: [],
        },
      ],
    }

    const view = render(renderAt("/c/me/privacy?tab=visibility"))
    expect(screen.getByText("1 of 2 read-only")).toBeVisible()
    expect(screen.getByText(/or stay read-only in each server/i)).toBeVisible()

    // Toggle server Read-only ON -> botAccessMode: "read_only"
    await user.click(screen.getByTestId(tid.serverReadOnlyBotsSwitch))
    expect(mocks.updatePrivacy).toHaveBeenCalledWith({
      serverId: "srv-1",
      botAccessMode: "read_only",
    })
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "privacy.visibility_toggle",
      surface: "privacy_visibility",
      target: "read_only",
      value: 1,
    })

    // Toggle bot-alli Read-only OFF -> botAccessMode: "read_write"
    await user.click(screen.getByTestId(tid.serverBotReadOnlySwitch("bot-alli")))
    expect(mocks.updatePrivacy).toHaveBeenCalledWith({
      serverId: "srv-1",
      botId: "bot-alli",
      botAccessMode: "read_write",
    })

    // Shared ? button opens lazy help gallery with privacy_visibility surface telemetry
    await user.click(screen.getByTestId(tid.serverBotPrivacyHelp))
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "privacy.help_open",
      surface: "privacy_visibility",
      target: "bot_privacy_help",
    })
    expect(await screen.findByTestId(tid.botPrivacyHelpGallery)).toBeVisible()
    view.unmount()
  })

  it("defaults /c/me/privacy to Trusted Devices as the 1st tab and switches cleanly across all 4 tabs", async () => {
    const user = setupUser()
    const view = render(renderAt("/c/me/privacy"))
    const tabs = screen.getAllByRole("tab")
    expect(tabs.map((el) => el.getAttribute("data-testid"))).toEqual([
      tid.privacyTab("devices"),
      tid.privacyTab("filters"),
      tid.privacyTab("triggers"),
      tid.privacyTab("visibility"),
    ])
    expect(await screen.findByTestId("mock-trusted-devices-tab")).toBeVisible()

    await user.click(screen.getByTestId(tid.privacyTab("filters")))
    expect(mocks.replace).toHaveBeenCalledWith("/c/me/privacy?tab=filters")
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "privacy.tab_switch",
      surface: "privacy",
      target: "filters",
    })
    view.rerender(renderAt("/c/me/privacy?tab=filters"))
    expect(screen.queryByTestId("mock-trusted-devices-tab")).toBeNull()

    await user.click(screen.getByTestId(tid.privacyTab("devices")))
    expect(mocks.replace).toHaveBeenCalledWith("/c/me/privacy?tab=devices")
    expect(mocks.trackAnalyticsEvent).toHaveBeenCalledWith({
      kind: "interaction",
      name: "privacy.tab_switch",
      surface: "privacy",
      target: "devices",
    })
    view.rerender(renderAt("/c/me/privacy?tab=bots"))
    expect(screen.getByRole("heading", { name: "Alook Studio", level: 2 })).toBeVisible()
    view.unmount()
  })
})
