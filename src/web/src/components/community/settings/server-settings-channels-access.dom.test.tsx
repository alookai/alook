import { createElement, type ComponentProps, type PropsWithChildren } from "react"
import { QueryClient } from "@tanstack/react-query"
import { CommunityTestProvider as QueryClientProvider } from "@/test/community-owner-fixture"
import { describe, expect, it, vi } from "vitest"
import { render, screen, setupUser, waitFor } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { ApiError } from "@/lib/errors"

vi.mock("./settings-shell.module.css", () => ({ default: { shell: "settings-shell" } }))
const apiFetchMock = vi.hoisted(() => vi.fn())
type MockInvite = {
  code: string
  creatorName: string
  uses: number
  maxUses: number | null
  expiresAt: string | null
  createdAt: string
}
const invitesState = vi.hoisted(() => ({
  invites: [] as MockInvite[],
  isLoading: false,
  isError: false,
  refreshFailed: false,
  error: undefined as unknown,
  isFetching: false,
  refetch: vi.fn(),
}))
vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/client")>(),
  apiFetch: apiFetchMock,
  toastApiError: vi.fn(),
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false, useBreakpoint: () => "desktop" }))
vi.mock("@/hooks/community/use-server-panels", () => ({
  useInvites: () => ({
    ...invitesState,
    data: invitesState.isError && invitesState.invites.length === 0
      ? undefined
      : { invites: invitesState.invites, observed: true },
    loading: invitesState.isLoading,
    failed: invitesState.isError,
    refreshFailed: invitesState.refreshFailed,
    observed: !invitesState.isError,
    isCurrentRead: () => !invitesState.isError,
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
vi.mock("@/hooks/community/use-bots", () => ({ useBots: () => ({ bots: [] }) }))
vi.mock("@/hooks/community/use-notification-settings", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/community/use-notification-settings")>(),
  useBotNotificationSetting: () => ({ data: undefined, isError: false, isLoading: false }),
  useSetBotNotificationSetting: () => ({ mutate: vi.fn(), isPending: false }),
}))

import { ServerSettings } from "./server-settings"
import { useServerSettingsEditor } from "./server-settings-editor"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"

function Settings(props: Omit<ComponentProps<typeof ServerSettings>, "editor" | "captureSaveFeedback">) {
  const editor = useServerSettingsEditor({ serverId: props.serverId, name: props.serverName, desc: "", open: true, onSave: async () => {} })
  const feedback = useCommunityViewSource(JSON.stringify(["server-settings-test", props.serverId]))
  return <ServerSettings {...props} editor={editor} captureSaveFeedback={feedback.capture} />
}

const props = { section: "overview" as const, setSection: vi.fn(), onClose: vi.fn(), serverId: "server-1", serverName: "Server", members: [] }

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children)
  return { client, wrapper }
}

describe("Channels tab access", () => {
  it("lets an administrator select Channels", async () => {
    const { client, wrapper } = setup()
    const setSection = vi.fn()
    const user = setupUser()
    const rendered = render(createElement(Settings, { ...props, isAdmin: true, setSection }), { wrapper })
    await user.click(screen.getByTestId(tid.settingsTab("channels")))
    expect(setSection).toHaveBeenCalledWith("channels")
    rendered.unmount()
    client.clear()
  })

  it("hides the entry and rejects a stale Channels selection after role loss", () => {
    const { client, wrapper } = setup()
    const rendered = render(createElement(Settings, { ...props, isAdmin: false, section: "channels" }), { wrapper })
    expect(screen.queryByTestId(tid.settingsTab("channels"))).not.toBeInTheDocument()
    expect(screen.getByRole("heading", { name: "Notifications" })).toBeVisible()
    expect(screen.queryByTestId(tid.settingsChannels)).not.toBeInTheDocument()
    rendered.unmount()
    client.clear()
  })

  it("requests only when Channels opens, and removes the list when the role is lost", async () => {
    apiFetchMock.mockReset().mockResolvedValue({ channels: [{ id: "private-1", name: "private-1", category: null, creator: null, createdAt: "2026-10-01T00:00:00.000Z" }] })
    const { client, wrapper } = setup()
    const rendered = render(createElement(Settings, { ...props, isAdmin: true }), { wrapper })
    expect(apiFetchMock).not.toHaveBeenCalled()
    rendered.rerender(createElement(Settings, { ...props, isAdmin: true, section: "members" }))
    expect(apiFetchMock).not.toHaveBeenCalled()
    rendered.rerender(createElement(Settings, { ...props, isAdmin: true, section: "channels" }))
    await waitFor(() => expect(screen.getByTestId(tid.settingsChannel("private-1"))).toBeVisible())
    expect(apiFetchMock).toHaveBeenCalledOnce()
    rendered.rerender(createElement(Settings, { ...props, isAdmin: false, section: "channels" }))
    expect(screen.queryByTestId(tid.settingsChannels)).not.toBeInTheDocument()
    expect(screen.queryByText("private-1")).not.toBeInTheDocument()
    expect(apiFetchMock).toHaveBeenCalledOnce()
    rendered.unmount()
    client.clear()
  })
})

it("shows failed invite reads with retry instead of an empty list", async () => {
  const { client, wrapper } = setup()
  invitesState.isError = true
  const rendered = render(createElement(Settings, { ...props, isAdmin: true, section: "invites" }), { wrapper })
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load invites.")
  expect(screen.queryByText(/No active invites/)).not.toBeInTheDocument()
  await setupUser().click(screen.getByRole("button", { name: "Retry" }))
  expect(invitesState.refetch).toHaveBeenCalledOnce()
  invitesState.isFetching = true
  rendered.rerender(createElement(Settings, { ...props, isAdmin: true, section: "invites" }))
  expect(screen.getByRole("button", { name: "Retrying…" })).toBeDisabled()
  invitesState.isError = false
  invitesState.isFetching = false
  rendered.rerender(createElement(Settings, { ...props, isAdmin: true, section: "invites" }))
  expect(screen.getByText(/No active invites/)).toBeInTheDocument()

  invitesState.invites = [{
    code: "abc123",
    creatorName: "Alice",
    uses: 0,
    maxUses: null,
    expiresAt: null,
    createdAt: "2026-10-01T00:00:00Z",
  }]
  invitesState.refreshFailed = true
  invitesState.error = new ApiError(
    "Couldn't connect. Try another network.",
    403,
    undefined,
    "/api/community/servers/server-1/invites",
    { kind: "network_blocked", code: "network_blocked", retryable: true, isJson: false },
  )
  rendered.rerender(createElement(Settings, { ...props, isAdmin: true, section: "invites" }))
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn't connect. Try another network.")
  await setupUser().click(screen.getByRole("button", { name: "Retry" }))
  expect(invitesState.refetch).toHaveBeenCalledTimes(2)

  invitesState.error = new Error("raw invite refresh failure")
  rendered.rerender(createElement(Settings, { ...props, isAdmin: true, section: "invites" }))
  expect(screen.getByRole("alert")).toHaveTextContent("Couldn't refresh invites.")

  invitesState.invites = []
  invitesState.refreshFailed = false
  invitesState.error = undefined
  rendered.unmount()
  client.clear()
})
