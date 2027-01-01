import { createElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen, setupUser, waitFor, within } from "@/test/react-dom-harness"
import { tid } from "@/lib/community/testids"
import { CHANNEL_DEFAULT_NOTIFICATION_INHERIT } from "@/lib/community/channels/default-notification-options"
import { ApiError } from "@/lib/errors"
import { CHANNEL_ERROR_MAP } from "@/lib/community/channels/channel-error-map"
import { ServerSettingsChannels, ServerSettingsChannelsView } from "./server-settings-channels"

const query = vi.hoisted(() => ({
  channels: undefined as unknown,
  isError: false,
  error: undefined as unknown,
  isFetching: false,
  forbidden: false,
  refetch: vi.fn(),
}))
const renameMutateAsync = vi.hoisted(() => vi.fn())
const toastApiErrorMock = vi.hoisted(() => vi.fn())
vi.mock("@/hooks/community/use-server-admin-channels", () => ({ useServerAdminChannels: () => query }))
vi.mock("@/hooks/community/mutations", () => ({ useRenameChannel: () => ({ mutateAsync: renameMutateAsync, isPending: false }) }))
vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/client")>(),
  toastApiError: toastApiErrorMock,
}))

beforeEach(() => {
  Object.assign(query, { channels: undefined, isError: false, error: undefined, isFetching: false, forbidden: false })
  query.refetch.mockReset()
  renameMutateAsync.mockReset().mockResolvedValue({ id: "public", name: "general", defaultNotificationLevel: null })
  toastApiErrorMock.mockReset()
})

describe("read-only channel metadata", () => {
  it("shows groups, channel names, creator handles and exact dates without navigation", () => {
    query.channels = [
      { id: "public", name: "general", category: null, creator: null, createdAt: "2026-10-01T00:00:00.000Z" },
      { id: "private", name: "long-private-name", category: { id: "cat", name: "PRIVATE GROUP", private: true }, creator: { name: "Alice", handle: "alice#0001" }, createdAt: "2026-10-01T01:00:00.000Z" },
    ]
    render(createElement(ServerSettingsChannels, { serverId: "server-1" }))
    const group = screen.getByRole("region", { name: "Group: PRIVATE GROUP" })
    expect(within(group).getByText("long-private-name")).toBeVisible()
    expect(within(group).getByText("@alice#0001")).toHaveAttribute("title", "@alice#0001")
    expect(within(group).getByText(/2026/).closest("time")).toHaveAttribute("datetime", "2026-10-01T01:00:00.000Z")
    expect(screen.getByRole("region", { name: "Group: Uncategorized" })).toBeVisible()
    expect(screen.getByText("Deleted user")).toBeVisible()
    expect(screen.queryByRole("link")).not.toBeInTheDocument()
    expect(screen.getByLabelText("Private group")).toBeVisible()
    expect(screen.queryByLabelText("Public group")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Group: PRIVATE GROUP" })).toHaveAttribute("aria-expanded", "true")
    expect(screen.getAllByRole("listitem")).toHaveLength(2)
  })

  it("collapses and expands the settings group without navigating or fetching again", async () => {
    query.channels = [{ id: "private", name: "private-forum", type: "forum", category: { id: "cat", name: "PRIVATE GROUP", private: true }, creator: null, createdAt: "2026-10-01T00:00:00.000Z" }]
    const user = setupUser()
    render(createElement(ServerSettingsChannels, { serverId: "server-1" }))
    const toggle = screen.getByRole("button", { name: "Group: PRIVATE GROUP" })
    await user.click(toggle)
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByTestId(tid.settingsChannel("private"))).not.toBeInTheDocument()
    await user.keyboard("{Enter}")
    expect(toggle).toHaveAttribute("aria-expanded", "true")
    expect(screen.getByTestId(tid.settingsChannel("private"))).toBeVisible()
    await user.keyboard(" ")
    expect(toggle).toHaveAttribute("aria-expanded", "false")
    expect(screen.queryByTestId(tid.settingsChannel("private"))).not.toBeInTheDocument()
    expect(query.refetch).not.toHaveBeenCalled()
  })

  it("distinguishes an unresolved request from an empty list using a grouped skeleton", () => {
    const rendered = render(createElement(ServerSettingsChannels, { serverId: "server-1" }))
    const status = screen.getByRole("status", { name: "Loading channels…" })
    expect(status).toHaveAttribute("aria-busy", "true")
    expect(status).toHaveTextContent("Loading channels…")
    expect(status.querySelector(".sr-only")).toHaveTextContent("Loading channels…")
    expect(status.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThanOrEqual(10)
    query.channels = []
    rendered.rerender(createElement(ServerSettingsChannels, { serverId: "server-1" }))
    expect(screen.getByText("No channels yet")).toBeVisible()
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("offers retry on failure, disables it during retry and retains loaded rows", async () => {
    query.isError = true
    const user = setupUser()
    const rendered = render(createElement(ServerSettingsChannels, { serverId: "server-1" }))
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load channels.")
    await user.click(screen.getByRole("button", { name: "Retry" }))
    expect(query.refetch).toHaveBeenCalledOnce()
    query.isFetching = true
    query.channels = [{ id: "public", name: "general", category: null, creator: null, createdAt: "2026-10-01T00:00:00.000Z" }]
    rendered.rerender(createElement(ServerSettingsChannels, { serverId: "server-1" }))
    expect(screen.getByTestId(tid.settingsChannel("public"))).toBeVisible()
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t refresh channels.")
    const retryingButton = screen.getByRole("button", { name: "Retrying…" })
    expect(retryingButton).toBeDisabled()
    expect(retryingButton.querySelector('[data-slot="spinner"]')).not.toBeNull()
    query.error = new ApiError("Couldn't connect. Try another network.", 403, undefined, "/api/community/channels", {
      kind: "network_blocked", code: "network_blocked", retryable: true, isJson: false,
    })
    rendered.rerender(createElement(ServerSettingsChannels, { serverId: "server-1" }))
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't connect. Try another network.")
  })

  it("renders no cached metadata after an authorization failure", () => {
    query.forbidden = true
    query.channels = [{ id: "private", name: "secret-name", category: null, creator: null, createdAt: "2026-10-01T00:00:00.000Z" }]
    render(createElement(ServerSettingsChannels, { serverId: "server-1" }))
    expect(screen.getByRole("alert")).toHaveTextContent("Only server admins")
    expect(screen.queryByText("secret-name")).not.toBeInTheDocument()
  })

  it("preserves memoized channel groups and formatted timestamps when toggling category collapse", async () => {
    query.channels = Array.from({ length: 200 }, (_, i) => ({
      id: `ch-${i}`,
      name: `channel-${i}`,
      type: "text" as const,
      position: i,
      private: false,
      category: {
        id: `cat-${i % 10}`,
        name: `Category ${i % 10}`,
        private: false,
      },
      createdAt: "2026-01-01T00:00:00.000Z",
      creator: { id: "u-0", handle: "user0#0001" },
    }))
    const user = setupUser()
    render(createElement(ServerSettingsChannels, { serverId: "server-1" }))
    const toLocaleSpy = vi.spyOn(Date.prototype, "toLocaleString")
    try {
      await user.click(screen.getByRole("button", { name: "Group: Category 0" }))
      expect(toLocaleSpy).not.toHaveBeenCalled()
    } finally {
      toLocaleSpy.mockRestore()
    }
  })

  it("renders ChannelSidebar-parity groups/rows with compact bell popup and PATCHes defaultNotificationLevel", async () => {
    const baseChannel = { id: "ch-announcements", name: "announcements", type: "text" as const, category: { id: "cat-public", name: "Workspace", private: false }, creator: { name: "Gus", handle: "gus#1813" }, createdAt: "2026-10-01T00:00:00.000Z" }
    query.channels = [{ ...baseChannel, defaultNotificationLevel: null }]
    const user = setupUser()
    const rendered = render(createElement(ServerSettingsChannels, { serverId: "server-1", serverDefaultNotificationLevel: "mentions" }))

    expect(screen.getByTestId(tid.settingsChannelsServerDefault)).toHaveTextContent("Server default:Only @mentions")
    expect(screen.getByRole("button", { name: "Group: Workspace" })).toHaveAttribute("data-slot", "channel-category-header")
    expect(screen.getByTestId(tid.settingsChannel("ch-announcements")).querySelector('[data-slot="settings-channel-row"]')).not.toBeNull()

    const bellTrigger = screen.getByTestId(tid.settingsChannelNotifSelect("ch-announcements"))
    expect(bellTrigger).toHaveAttribute("data-notif-level", "inherit")

    for (const [value, expectedLevel] of [
      ["all", "all"],
      ["mentions", "mentions"],
      ["nothing", "nothing"],
      [CHANNEL_DEFAULT_NOTIFICATION_INHERIT, null],
    ] as const) {
      await waitFor(() => expect(bellTrigger).not.toBeDisabled())
      await user.click(bellTrigger)
      const option = await screen.findByTestId(tid.settingsChannelNotifOption("ch-announcements", value))
      await waitFor(() => expect(getComputedStyle(option).pointerEvents).not.toBe("none"))
      if (value === "all") {
        expect(screen.getByTestId(tid.settingsChannelNotifOption("ch-announcements", CHANNEL_DEFAULT_NOTIFICATION_INHERIT)))
          .toHaveTextContent("Follows server default (Only @mentions)")
      }
      await user.click(option)
      await waitFor(() => expect(renameMutateAsync).toHaveBeenLastCalledWith({
        serverId: "server-1",
        channelId: "ch-announcements",
        defaultNotificationLevel: expectedLevel,
      }))
      query.channels = [{ ...baseChannel, defaultNotificationLevel: expectedLevel }]
      rendered.rerender(createElement(ServerSettingsChannels, { serverId: "server-1", serverDefaultNotificationLevel: "mentions" }))
      expect(bellTrigger).toHaveAttribute("data-notif-level", expectedLevel ?? "inherit")
      if (expectedLevel === "mentions") expect(bellTrigger.querySelector('[data-notif-indicator="mentions"]')).not.toBeNull()
    }
  })

  it("rolls back optimistic bell state and surfaces toastApiError on failed PATCH", async () => {
    let rejectPatch!: (error: Error) => void
    renameMutateAsync.mockReturnValueOnce(new Promise((_, reject) => { rejectPatch = reject }))
    query.channels = [{ id: "ch-general", name: "general", type: "text", category: { id: "cat-public", name: "Workspace", private: false }, creator: null, createdAt: "2026-10-01T00:00:00.000Z", defaultNotificationLevel: null }]
    const user = setupUser()
    render(createElement(ServerSettingsChannels, { serverId: "server-1", serverDefaultNotificationLevel: "mentions" }))
    const trigger = screen.getByTestId(tid.settingsChannelNotifSelect("ch-general"))
    await user.click(trigger)
    await user.click(await screen.findByTestId(tid.settingsChannelNotifOption("ch-general", "all")))
    expect(trigger).toHaveAttribute("data-notif-level", "all")
    expect(trigger).toBeDisabled()

    const failure = new Error("forbidden")
    rejectPatch(failure)
    await waitFor(() => {
      expect(trigger).toHaveAttribute("data-notif-level", "inherit")
      expect(trigger).not.toBeDisabled()
      expect(toastApiErrorMock).toHaveBeenCalledWith(
        failure,
        "Failed to update channel notifications",
        { map: CHANNEL_ERROR_MAP },
      )
    })
  })

  it("renders AdminChannel defaultNotificationLevel and disables the bell for unjoined private channels without invoking onSetChannelDefaultNotificationLevel", async () => {
    const onSet = vi.fn()
    const user = setupUser()
    render(
      createElement(ServerSettingsChannelsView, {
        channels: [
          { id: "ch-public", name: "announcements", type: "text", category: { id: "cat-public", name: "Workspace", private: false }, creator: null, createdAt: "2026-10-01T00:00:00.000Z", defaultNotificationLevel: "all", hasChannelAccess: true },
          { id: "ch-unjoined-private", name: "secret-ops", type: "text", category: { id: "cat-private", name: "Private Core", private: true }, creator: null, createdAt: "2026-10-01T00:00:00.000Z", defaultNotificationLevel: "nothing", hasChannelAccess: false },
        ],
        serverDefaultNotificationLevel: "mentions",
        onSetChannelDefaultNotificationLevel: onSet,
      }),
    )
    const publicBell = screen.getByTestId(tid.settingsChannelNotifSelect("ch-public"))
    expect(publicBell).toHaveAttribute("data-notif-level", "all")
    expect(publicBell).not.toBeDisabled()

    const unjoinedBell = screen.getByTestId(tid.settingsChannelNotifSelect("ch-unjoined-private"))
    expect(unjoinedBell).toHaveAttribute("data-notif-level", "nothing")
    expect(unjoinedBell).toBeDisabled()
    await user.click(unjoinedBell)
    expect(screen.queryByTestId(tid.settingsChannelNotifOption("ch-unjoined-private", "all"))).not.toBeInTheDocument()
    expect(onSet).not.toHaveBeenCalled()
  })
})
