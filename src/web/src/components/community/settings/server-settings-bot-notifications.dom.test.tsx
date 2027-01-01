import { createElement, type PropsWithChildren } from "react"
import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { act, render, setupUser, waitFor } from "@/test/react-dom-harness"
import { communityKeys } from "@/lib/query-keys"
import { ApiError } from "@/lib/errors"

const api = vi.hoisted(() => vi.fn())
const toast = vi.hoisted(() => vi.fn())
const ownedBots = vi.hoisted(() => ({
  current: [{ id: "bot-a", name: "Bot A" }, { id: "bot-b", name: "Bot B" }] as Array<{ id: string; name: string }>,
}))
vi.mock("@/lib/api/client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api/client")>(),
  apiFetch: api,
  toastApiError: toast,
}))
vi.mock("@/hooks/community/use-bots", () => ({ useBots: () => ({ bots: ownedBots.current }) }))
vi.mock("./settings-shell.module.css", () => ({ default: { shell: "settings-shell" } }))

import { SERVER_ERROR_MAP } from "@/lib/community/servers/server-error-map"
import { SettingsMembers, SettingsNotifications } from "./server-settings"

function myPreferencesResponse(memberOwnedBotIds: string[], serverId = "server") {
  return {
    serverId,
    allowBotInPrivateWithoutOwner: false,
    unattendedPrivateChannels: [],
    memberOwnedBotIds,
  }
}

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client }, children)
  return { client, wrapper }
}

beforeEach(() => {
  api.mockReset()
  toast.mockReset()
  ownedBots.current = [{ id: "bot-a", name: "Bot A" }, { id: "bot-b", name: "Bot B" }]
})

describe("Bot notification display and actual mutation admission", () => {
  it("shows a restored value and blocks interaction until the exact real GET completes", async () => {
    const user = setupUser(), { client, wrapper } = setup()
    client.setQueryData(communityKeys.botNotificationSetting("bot-a", "server", "server"), { level: "mentions", serverId: "server", observed: false })
    let release!: (data: unknown) => void
    const held = new Promise(resolve => { release = resolve })
    let updated = false
    api.mockImplementation((path: string, options: { method?: string } = {}) => {
      if (path.endsWith("/my-preferences")) return Promise.resolve(myPreferencesResponse(["bot-a", "bot-b"]))
      if (options.method === "PUT") { updated = true; return Promise.resolve({}) }
      return updated ? Promise.resolve({ level: "all" }) : held
    })
    const view = render(<SettingsNotifications serverId="server" serverName="Acme" />, { wrapper })
    expect(view.getByText("Choose which messages in Acme notify you.")).toBeTruthy()
    await user.click(await view.findByRole("tab", { name: "Bot A" }))
    expect(view.getByText("Choose which messages in Acme wake Bot A up.")).toBeTruthy()
    const all = view.getByRole("radio", { name: /All messages/ })
    const mentions = view.getByRole("radio", { name: /Only when @mentioned/ })
    expect(view.queryByText(/marks older unread/i)).toBeNull()
    expect(mentions).toHaveAttribute("aria-checked", "true")
    expect(all).toHaveAttribute("aria-disabled", "true")
    await user.click(all)
    expect(api.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(0)
    await act(async () => { release({ level: "mentions" }) })
    await waitFor(() => expect(all).not.toHaveAttribute("aria-disabled", "true"))
    await user.click(all)
    await waitFor(() => expect(api.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(1))
    expect(api).toHaveBeenCalledWith("/api/community/bots/bot-a/notifications/server/server", expect.objectContaining({ method: "PUT", body: JSON.stringify({ level: "all" }), authenticationAccount: "viewer" }))
    await waitFor(() => expect(all).toHaveAttribute("aria-checked", "true"))
  })

  it("retains an old selection on an ordinary failure and uses the existing Retry", async () => {
    const user = setupUser(), { client, wrapper } = setup()
    client.setQueryData(communityKeys.botNotificationSetting("bot-a", "server", "server"), { level: "mentions", serverId: "server", observed: false })
    let botNotifCalls = 0
    api.mockImplementation((path: string) => {
      if (path.endsWith("/my-preferences")) return Promise.resolve(myPreferencesResponse(["bot-a", "bot-b"]))
      botNotifCalls += 1
      if (botNotifCalls === 1) return Promise.reject(new ApiError("offline", 503))
      return Promise.resolve({ level: "mentions" })
    })
    const view = render(<SettingsNotifications serverId="server" serverName="Acme" />, { wrapper })
    expect(view.getByText("Choose which messages in Acme notify you.")).toBeTruthy()
    await user.click(await view.findByRole("tab", { name: "Bot A" }))
    expect(view.getByText("Choose which messages in Acme wake Bot A up.")).toBeTruthy()
    await waitFor(() => expect(view.getByText("Couldn't refresh bot notifications.")).toBeTruthy())
    expect(view.queryByText("This bot cannot access this server.")).toBeNull()
    const mentions = view.getByRole("radio", { name: /Only when @mentioned/ })
    expect(mentions).toHaveAttribute("aria-checked", "true")
    expect(mentions).toHaveAttribute("aria-disabled", "true")
    await user.click(view.getByRole("radio", { name: /All messages/ }))
    expect(api.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(0)
    await user.click(view.getByRole("button", { name: /Retry/ }))
    await waitFor(() => expect(mentions).not.toHaveAttribute("aria-disabled", "true"))
    expect(api.mock.calls.filter(([, options]) => options?.method)).toHaveLength(0)
  })

  it("keeps an issued write with its original Bot when the selected actor changes", async () => {
    const user = setupUser(), { wrapper } = setup()
    let release!: (data: unknown) => void
    const held = new Promise(resolve => { release = resolve })
    api.mockImplementation((path: string, options: { method?: string } = {}) => {
      if (path.endsWith("/my-preferences")) return Promise.resolve(myPreferencesResponse(["bot-a", "bot-b"]))
      return options.method === "PUT" ? held
        : Promise.resolve({ level: path.includes("bot-a") ? "mentions" : "nothing" })
    })
    const view = render(<SettingsNotifications serverId="server" serverName="Acme" />, { wrapper })
    expect(view.getByText("Choose which messages in Acme notify you.")).toBeTruthy()
    await user.click(await view.findByRole("tab", { name: "Bot A" }))
    expect(view.getByText("Choose which messages in Acme wake Bot A up.")).toBeTruthy()
    const all = view.getByRole("radio", { name: /All messages/ })
    await waitFor(() => expect(all).not.toHaveAttribute("aria-disabled", "true"))
    await user.click(all)
    await waitFor(() => expect(api.mock.calls.some(([, options]) => options?.method === "PUT")).toBe(true))
    const request = api.mock.calls.find(([, options]) => options?.method === "PUT")!
    await user.click(view.getByRole("tab", { name: "Bot B" }))
    expect(request[1].signal.aborted).toBe(true)
    await act(async () => { release({}) })
    const nothing = view.getByRole("radio", { name: /^Off\b/ })
    await waitFor(() => expect(nothing).toHaveAttribute("aria-checked", "true"))
    expect(api.mock.calls.filter(([, options]) => options?.method === "PUT").map(([path]) => path)).toEqual(["/api/community/bots/bot-a/notifications/server/server"])
    expect(toast).not.toHaveBeenCalled()
  })

  it("lists only owned bots that belong to this server and hides non-member bots", async () => {
    const { wrapper } = setup()
    ownedBots.current = [
      { id: "bot-a", name: "Bot A" },
      { id: "bot-outside", name: "Outside Bot" },
    ]
    api.mockImplementation((path: string) => {
      if (path.endsWith("/my-preferences")) return Promise.resolve(myPreferencesResponse(["bot-a"]))
      return Promise.resolve({ level: "mentions" })
    })
    const view = render(<SettingsNotifications serverId="server" serverName="Acme" />, { wrapper })
    expect(await view.findByRole("tab", { name: "Bot A" })).toBeInTheDocument()
    expect(view.getByRole("tab", { name: "You" })).toBeInTheDocument()
    expect(view.queryByRole("tab", { name: "Outside Bot" })).toBeNull()
  })

  it("omits the actor bar when the user owns bots but none are in this server", async () => {
    const { wrapper } = setup()
    api.mockImplementation((path: string) => {
      if (path.endsWith("/my-preferences")) return Promise.resolve(myPreferencesResponse([]))
      return Promise.resolve({ level: "mentions" })
    })
    const view = render(<SettingsNotifications serverId="server" serverName="Acme" />, { wrapper })
    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/community/servers/server/my-preferences", expect.anything()))
    expect(view.queryByRole("tab", { name: "You" })).toBeNull()
    expect(view.queryByRole("tab", { name: "Bot A" })).toBeNull()
    expect(view.queryByRole("tab", { name: "Bot B" })).toBeNull()
  })

  it("does not flash non-member bots while loading and keeps personal settings interactive", async () => {
    const user = setupUser(), { wrapper } = setup()
    const onSetLevel = vi.fn()
    let releasePrefs!: (data: unknown) => void
    api.mockImplementation((path: string) => {
      if (path.endsWith("/my-preferences")) return new Promise((resolve) => { releasePrefs = resolve })
      return Promise.resolve({ level: "mentions" })
    })
    const view = render(<SettingsNotifications serverId="server" serverName="Acme" level="All Messages" onSetLevel={onSetLevel} />, { wrapper })
    expect(view.queryByRole("tab", { name: "Bot A" })).toBeNull()
    expect(view.queryByRole("tab", { name: "Bot B" })).toBeNull()
    await user.click(view.getByRole("radio", { name: /Mentions only/ }))
    expect(onSetLevel).toHaveBeenCalledExactlyOnceWith("Only @mentions")
    await act(async () => { releasePrefs(myPreferencesResponse(["bot-a"])) })
    expect(await view.findByRole("tab", { name: "Bot A" })).toBeInTheDocument()
    expect(view.queryByRole("tab", { name: "Bot B" })).toBeNull()
  })

  it("shows an inline retry banner when server bot membership fails and recovers on Retry", async () => {
    const user = setupUser(), { wrapper } = setup()
    const onSetLevel = vi.fn()
    let attempts = 0
    api.mockImplementation((path: string) => {
      if (path.endsWith("/my-preferences")) {
        attempts += 1
        return attempts === 1
          ? Promise.reject(new ApiError("Something went wrong.", 503))
          : attempts === 2
            ? Promise.reject(new Error("raw prefs error"))
            : Promise.resolve(myPreferencesResponse(["bot-a"]))
      }
      return Promise.resolve({ level: "mentions" })
    })
    const view = render(
      <SettingsNotifications
        serverId="server"
        serverName="Acme"
        level="All Messages"
        onSetLevel={onSetLevel}
      />,
      { wrapper },
    )
    expect(await view.findByRole("alert")).toHaveTextContent("Something went wrong.")
    await user.click(view.getByRole("radio", { name: /Mentions only/ }))
    expect(onSetLevel).toHaveBeenCalledExactlyOnceWith("Only @mentions")
    await user.click(view.getByRole("button", { name: "Retry" }))
    await waitFor(() =>
      expect(view.getByRole("alert")).toHaveTextContent("Couldn't load your bots for this server."),
    )
    await user.click(view.getByRole("button", { name: "Retry" }))
    expect(await view.findByRole("tab", { name: "Bot A" })).toBeInTheDocument()
    expect(view.queryByRole("tab", { name: "Bot B" })).toBeNull()
  })

  it("falls back to You when the currently selected bot leaves this server", async () => {
    const user = setupUser(), { client, wrapper } = setup()
    let currentMemberBots = ["bot-a", "bot-b"]
    api.mockImplementation((path: string) => {
      if (path.endsWith("/my-preferences")) return Promise.resolve(myPreferencesResponse(currentMemberBots))
      return Promise.resolve({ level: "mentions" })
    })
    const view = render(<SettingsNotifications serverId="server" serverName="Acme" />, { wrapper })
    await user.click(await view.findByRole("tab", { name: "Bot A" }))
    expect(view.getByText("Choose which messages in Acme wake Bot A up.")).toBeInTheDocument()

    currentMemberBots = ["bot-b"]
    await act(async () => {
      await client.invalidateQueries({ queryKey: communityKeys.serverMyPreferences("server"), exact: true })
    })
    await waitFor(() => expect(view.queryByRole("tab", { name: "Bot A" })).toBeNull())
    expect(view.getByText("Choose which messages in Acme notify you.")).toBeInTheDocument()
    expect(view.getByRole("tab", { name: "Bot B" })).toBeInTheDocument()
  })

  it("exposes Use server default for bots and sends DELETE to clear a bot server override", async () => {
    const user = setupUser(), { wrapper } = setup()
    let currentLevel: string | null = "all"
    api.mockImplementation((path: string, options: { method?: string } = {}) => {
      if (path.endsWith("/my-preferences")) return Promise.resolve(myPreferencesResponse(["bot-a"]))
      if (options.method === "DELETE") {
        currentLevel = null
        return Promise.resolve(undefined)
      }
      return Promise.resolve({ level: currentLevel })
    })

    const view = render(
      <SettingsNotifications
        serverId="server"
        serverName="Acme"
        serverDefaultNotificationLevel="mentions"
      />,
      { wrapper },
    )
    await user.click(await view.findByRole("tab", { name: "Bot A" }))
    const defaultRadio = view.getByRole("radio", { name: /Use server default \(Only @mentions\)/i })
    await waitFor(() => expect(defaultRadio).not.toHaveAttribute("aria-disabled", "true"))
    expect(view.getByRole("radio", { name: /All messages/ })).toHaveAttribute("aria-checked", "true")

    await user.click(defaultRadio)
    await waitFor(() => expect(api).toHaveBeenCalledWith(
      "/api/community/bots/bot-a/notifications/server/server",
      expect.objectContaining({ method: "DELETE", authenticationAccount: "viewer" }),
    ))
    await waitFor(() => expect(defaultRadio).toHaveAttribute("aria-checked", "true"))
  })

  it("reports a toast when updating bot notification settings fails", async () => {
    const user = setupUser()
    const { wrapper } = setup()
    api.mockImplementation((path: string, options: { method?: string } = {}) => {
      if (path.endsWith("/my-preferences")) return Promise.resolve(myPreferencesResponse(["bot-a"]))
      if (options.method === "PUT") return Promise.reject(new ApiError("Failed", 500))
      return Promise.resolve({ level: "mentions" })
    })

    const view = render(<SettingsNotifications serverId="server" serverName="Acme" />, { wrapper })
    await user.click(await view.findByRole("tab", { name: "Bot A" }))
    const allRadio = view.getByRole("radio", { name: /All messages/ })
    await waitFor(() => expect(allRadio).not.toHaveAttribute("aria-disabled", "true"))
    await user.click(allRadio)

    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith(
        expect.any(ApiError),
        "Failed to update bot notifications",
        { map: SERVER_ERROR_MAP },
      )
    })
  })

  it("shows forbidden notice when the selected bot cannot access the server", async () => {
    const user = setupUser()
    const { wrapper } = setup()
    api.mockImplementation((path: string) => {
      if (path.endsWith("/my-preferences")) return Promise.resolve(myPreferencesResponse(["bot-a"]))
      return Promise.reject(new ApiError("Forbidden", 403))
    })

    const view = render(<SettingsNotifications serverId="server" serverName="Acme" />, { wrapper })
    await user.click(await view.findByRole("tab", { name: "Bot A" }))
    expect(await view.findByText("This bot cannot access this server.")).toBeInTheDocument()
  })
})

describe("SettingsMembers removal confirmation", () => {
  it("asks for confirmation before removing a server member", async () => {
    const user = setupUser()
    const onKickMember = vi.fn()
    const origOffsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight")
    const origClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight")
    const origRO = globalThis.ResizeObserver
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 600 })
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 })
    globalThis.ResizeObserver = class {
      cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) { this.cb = cb }
      observe(target: Element) {
        this.cb([{ target, contentRect: { width: 480, height: 600 } as DOMRectReadOnly, borderBoxSize: [{ blockSize: 600, inlineSize: 480 }] } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver)
      }
      unobserve() {}
      disconnect() {}
    } as typeof ResizeObserver
    try {
      const view = render(
        <SettingsMembers
          known
          members={[
            { id: "m_owner", userId: "u_owner", name: "Owner", discriminator: "0001", avatar: "O", avatarVersion: 0, status: "online", sub: "", role: "owner" },
            { id: "m_alice", userId: "u_alice", name: "Alice", discriminator: "0002", avatar: "A", avatarVersion: 0, status: "online", sub: "", role: "member" },
          ]}
          onKickMember={onKickMember}
        />,
      )
      await user.click(await view.findByRole("button", { name: "Remove member" }))
      expect(view.getByText("Remove Alice from this server?")).toBeInTheDocument()
      expect(onKickMember).not.toHaveBeenCalled()

      await user.click(view.getByRole("button", { name: "Cancel" }))
      expect(onKickMember).not.toHaveBeenCalled()

      await user.click(view.getByRole("button", { name: "Remove member" }))
      await user.click(view.getByRole("button", { name: "Remove" }))
      expect(onKickMember).toHaveBeenCalledExactlyOnceWith("m_alice")

      view.rerender(
        <SettingsMembers
          known
          failed
          error={new ApiError(
            "Couldn't connect. Try another network.",
            403,
            undefined,
            "/api/community/servers/s/members",
            { kind: "network_blocked", code: "network_blocked", retryable: true, isJson: false },
          )}
          members={[]}
          onRetry={vi.fn()}
        />,
      )
      expect(view.getByRole("alert")).toHaveTextContent("Couldn't connect. Try another network.")

      view.rerender(
        <SettingsMembers
          known
          failed
          error={new Error("raw refresh error")}
          members={[]}
          onRetry={vi.fn()}
        />,
      )
      expect(view.getByRole("alert")).toHaveTextContent("Couldn't refresh members.")

      view.rerender(
        <SettingsMembers
          known={false}
          failed
          error={new Error("raw load error")}
          members={[]}
          onRetry={vi.fn()}
        />,
      )
      expect(view.getByRole("alert")).toHaveTextContent("Couldn't load members.")
    } finally {
      globalThis.ResizeObserver = origRO
      if (origOffsetHeight) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetHeight)
      if (origClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientHeight)
    }
  })
})
