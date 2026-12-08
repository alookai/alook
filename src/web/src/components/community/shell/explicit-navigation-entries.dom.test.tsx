import { CommunityTestProvider as QueryClientProvider } from "@/test/community-owner-fixture"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { createElement, useLayoutEffect } from "react"
import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@/test/react-dom-harness"

import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { useBotListController } from "../bots/bot-list-controller"
import type { BotSummary } from "@/hooks/community/use-bots"
import { CommunityInviteCard } from "../social/community-invite-card"
import { useCommunityNavigationController } from "./use-community-navigation-controller"
import { CurrentUserProvider } from "@/contexts/community/current-user"
import MeFriendsPage from "@/components/community/social/friends-route"

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  createDm: vi.fn(),
  join: vi.fn(),
  alreadyMember: false,
  inviteInfo: vi.fn(),
}))
vi.mock("@/lib/api/client", () => ({ apiFetch: (...args: unknown[]) => mocks.inviteInfo(...args), toastApiError: vi.fn() }))

vi.mock("next/navigation", () => ({
  usePathname: () => "/c/me/bots",
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: mocks.push, replace: vi.fn(), prefetch: vi.fn() }),
}))
vi.mock("@/hooks/community/use-bots", () => ({
  useBots: () => ({ bots: [], isLoading: false }),
  useBotUsage: () => ({ data: undefined, isPending: false, isError: false, refetch: vi.fn() }),
  useDeleteBot: () => ({}),
  useResetBotSession: () => ({}),
  useResetMachineAgents: () => ({}),
  useSetBotActive: () => ({}),
}))
vi.mock("@/hooks/community/use-machines", () => ({
  useMachines: () => ({ machines: [{ id: "machine", status: "online" }], isLoading: false }),
}))
vi.mock("@/lib/community-db/projections", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/community-db/projections")>(), useCanonicalProfilesByUserId: () => new Map() }))
vi.mock("@/hooks/community/mutations", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/community/mutations")>(),
  useCreateOrGetDm: () => ({ mutateAsync: mocks.createDm }),
  useSendFriendRequest: () => ({}),
  useAcceptFriendRequest: () => ({}),
  useRejectFriendRequest: () => ({}),
  useCancelBotFriendRequest: () => ({}),
  useRemoveFriend: () => ({}),
  useBlockUser: () => ({}),
  useUnblockUser: () => ({}),
}))
vi.mock("@/hooks/use-mobile", () => ({ useBreakpoint: () => "desktop" }))
vi.mock("@/hooks/community/use-friends", () => ({
  useFriends: () => ({ friends: [], pending: [], blocked: [], isLoading: false }),
}))
vi.mock("@/components/community/social/friends-page", () => ({
  FriendsPage: ({ onDm }: { onDm: (id: string) => Promise<void> }) => createElement("button", {
    onClick: () => { void onDm("friend") },
  }, "Friends DM"),
}))
vi.mock("@/hooks/community/use-servers", () => ({
  useServers: () => ({ servers: mocks.alreadyMember ? [{ id: "server" }] : [] }),
}))
vi.mock("@/hooks/community/mutations/servers", () => ({
  useJoinServer: () => ({ mutateAsync: mocks.join, isPending: false }),
}))
vi.mock("../server-icon", () => ({ ServerIcon: () => null }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function renderEntries() {
  const queryClient = new QueryClient()
  let navigation!: ReturnType<typeof useCommunityNavigationController>
  let bots!: ReturnType<typeof useBotListController>
  function Capture() {
    const currentNavigation = useCommunityNavigationController({ ...normalizeCommunityHref("/c/me/bots"), revision: 0 })
    navigation = currentNavigation
    bots = useBotListController()
    useLayoutEffect(() => {
      createCommunityDbRegistry(queryClient, "viewer").runtime.ui.actions.registerUiHandlers({
        cancelPendingNavigation: currentNavigation.cancelPendingNavigation,
        navigatePath: currentNavigation.push,
      })
    }, [currentNavigation.cancelPendingNavigation, currentNavigation.push])
    return createElement("div", null,
      createElement(CommunityInviteCard, { token: "invite", perspective: "recipient" }),
      createElement(MeFriendsPage),
    )
  }
  render(
    <QueryClientProvider client={queryClient}>
      <CurrentUserProvider initialUser={{ id: "viewer", name: "Viewer", email: "viewer@test.local", avatar: "" }}>
        <Capture />
      </CurrentUserProvider>
    </QueryClientProvider>,
  )
  return { queryClient, get navigation() { return navigation }, get bots() { return bots } }
}

const bot = { id: "bot" } as BotSummary
beforeEach(() => {
  vi.clearAllMocks()
  mocks.alreadyMember = false
  mocks.inviteInfo.mockResolvedValue({ serverId: "server", serverName: "Server", serverIcon: null, memberCount: 1 })

})


describe("real navigation entry actions", () => {
  it.each(["bot DM", "invite Join", "Friends DM"])(
    "%s supersedes the old resolver before its own mutation completes",
    async (entry) => {
      const mutation = deferred<{ conversation: { id: string }; serverId: string }>()
      mocks.createDm.mockReturnValue(mutation.promise)
      mocks.join.mockReturnValue(mutation.promise)
      const view = renderEntries()
      await waitFor(() => expect(screen.getByRole("button", { name: "Join" })).toBeEnabled())
      const old = deferred<string>()
      let oldResult!: Promise<boolean>
      act(() => { oldResult = view.navigation.resolveAndPush(() => old.promise) })
      act(() => {
        if (entry === "bot DM") void view.bots.chatWithBot(bot)
        else fireEvent.click(screen.getByRole("button", { name: entry === "invite Join" ? "Join" : "Friends DM" }))
      })
      expect(mocks.push).not.toHaveBeenCalled()
      await act(async () => {
        old.resolve("/c/me/old")
        expect(await oldResult).toBe(false)
      })
      expect(mocks.push).not.toHaveBeenCalled()
      await act(async () => mutation.resolve({ conversation: { id: "new" }, serverId: "server" }))
      expect(mocks.push.mock.calls).toEqual([[entry === "invite Join" ? "/c/channels/server" : "/c/me/new"]])
    },
  )

  it.each(["Go to Server", "Machines", "Reconnect", "Bot audit"])(
    "%s supersedes an older unresolved destination",
    async (entry) => {
      mocks.alreadyMember = true
      const view = renderEntries()
      await waitFor(() => expect(screen.getByRole("button", { name: "Go to Server" })).toBeEnabled())
      const old = deferred<string>()
      let result!: Promise<boolean>
      act(() => { result = view.navigation.resolveAndPush(() => old.promise) })
      act(() => {
        if (entry === "Go to Server") fireEvent.click(screen.getByRole("button", { name: entry }))
        else if (entry === "Machines") view.bots.openMachines()
        else if (entry === "Reconnect") view.bots.bringMachineOnline("machine")
        else view.bots.openActivity(bot)
      })
      await act(async () => { old.resolve("/c/me/old"); expect(await result).toBe(false) })
      expect(mocks.push).toHaveBeenCalledOnce()
      expect(mocks.push).not.toHaveBeenCalledWith("/c/me/old")
    },
  )

  it("opening the bot creation dialog preserves the pending intent", () => {
    const view = renderEntries()
    act(() => view.navigation.push("/c/me/old"))
    act(() => view.bots.openCreate())
    expect(view.bots.createOpen).toBe(true)
    expect(view.navigation.pendingHref).toBe("/c/me/old")
    expect(mocks.push).toHaveBeenCalledOnce()
  })
})
