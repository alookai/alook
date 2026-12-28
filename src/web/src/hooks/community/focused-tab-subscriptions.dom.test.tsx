import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, render } from "@/test/react-dom-harness"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { CommunityDbProvider } from "@/lib/community-db/projections"
import { getCommunityRuntime } from "@/stores/community/runtime"
import { FocusedTabSubscriptions } from "./focused-tab-subscriptions"

const mocks = vi.hoisted(() => ({
  usePresence: vi.fn(),
  useServer: vi.fn(),
  useServers: vi.fn(),
  useServerFollowingBots: vi.fn(),
  useDmFollowingBots: vi.fn(),
  useDms: vi.fn(),
  useFriendsPresence: vi.fn(),
  runAuthoritativeServerEject: vi.fn(),
  replace: vi.fn(),
  pathname: "/c/channels/srv_1/ch_1",
  revokedServerIds: new Set<string>(),
}))

vi.mock("@/hooks/community/use-server-panels", () => ({
  usePresence: (...args: unknown[]) => mocks.usePresence(...args),
}))
vi.mock("@/hooks/community/use-servers", () => ({
  useServer: (...args: unknown[]) => mocks.useServer(...args),
  useServers: (...args: unknown[]) => mocks.useServers(...args),
}))
vi.mock("@/hooks/community/use-channel-following-bots", () => ({
  useServerFollowingBots: (...args: unknown[]) => mocks.useServerFollowingBots(...args),
  useDmFollowingBots: (...args: unknown[]) => mocks.useDmFollowingBots(...args),
}))
vi.mock("@/hooks/community/use-dms", () => ({
  useDms: (...args: unknown[]) => mocks.useDms(...args),
}))
vi.mock("@/hooks/community/use-friends", () => ({
  useFriendsPresence: (...args: unknown[]) => mocks.useFriendsPresence(...args),
}))
vi.mock("@/hooks/community/use-community-application-location", () => ({
  useCommunityApplicationLocation: () => ({ pathname: mocks.pathname }),
}))
vi.mock("@/lib/community/navigation/navigation", () => ({
  useCommunityHistoryRouter: () => ({ replace: mocks.replace }),
}))
vi.mock("@/lib/community/channels/eject-server", () => ({
  consumeVoluntaryLeave: () => false,
  isOwnerServerDeleteRouteProtected: () => false,
  runAuthoritativeServerEject: (...args: unknown[]) => mocks.runAuthoritativeServerEject(...args),
}))
vi.mock("@/stores/community/ws", () => ({
  useCommunityWsStore: (selector: (state: { revokedServerIds: Set<string> }) => unknown) =>
    selector({ revokedServerIds: mocks.revokedServerIds }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  mocks.pathname = "/c/channels/srv_1/ch_1"
  mocks.revokedServerIds = new Set()
  mocks.useServer.mockReturnValue({ server: { id: "srv_1", categories: [] } })
  mocks.useServers.mockReturnValue({ servers: [{ id: "srv_1" }], isSuccess: true, isLiveAuthoritative: true, isFetching: false })
  mocks.runAuthoritativeServerEject.mockReturnValue(false)
})

describe("FocusedTabSubscriptions", () => {
  it("safely renders nothing when QueryClient or CommunityDbRegistry is absent", () => {
    const view = render(<FocusedTabSubscriptions serverId="srv_1" routeCommitted accountId="u_1" />)
    expect(view.container.innerHTML).toBe("")
    expect(mocks.usePresence).not.toHaveBeenCalled()
    expect(mocks.useDms).not.toHaveBeenCalled()
    view.unmount()
  })

  it("keeps server presence and authoritative eject active, resets eject across account switches, and reacts to serverEject store updates", () => {
    window.history.replaceState(null, "", "/c/channels/srv_1/ch_1")
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "u_1")
    mocks.runAuthoritativeServerEject.mockReturnValueOnce(true).mockReturnValue(false)
    const view = render(
      <QueryClientProvider client={client}>
        <CommunityDbProvider registry={registry}>
          <FocusedTabSubscriptions serverId="srv_1" routeCommitted accountId="u_1" />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )
    expect(view.container.innerHTML).toBe("")
    expect(mocks.useServer).toHaveBeenLastCalledWith("srv_1")
    expect(mocks.usePresence).toHaveBeenCalledWith("srv_1")
    expect(mocks.useServerFollowingBots).toHaveBeenLastCalledWith("srv_1")
    expect(mocks.useDmFollowingBots).not.toHaveBeenCalled()
    expect(mocks.runAuthoritativeServerEject).toHaveBeenCalledWith(expect.objectContaining({
      serverId: "srv_1",
      accountId: "u_1",
      isSuccess: true,
    }))
    expect(mocks.useDms).not.toHaveBeenCalled()

    // Account switch onto the same serverId must reset eject tracking and evaluate eject for the new account.
    mocks.runAuthoritativeServerEject.mockClear()
    view.rerender(
      <QueryClientProvider client={client}>
        <CommunityDbProvider registry={registry}>
          <FocusedTabSubscriptions serverId="srv_1" routeCommitted accountId="u_2" />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )
    expect(mocks.runAuthoritativeServerEject).toHaveBeenCalledWith(expect.objectContaining({
      serverId: "srv_1",
      accountId: "u_2",
    }))

    // Reactive owner-delete protection via serverEject store pauses useServer(serverId) immediately.
    act(() => {
      getCommunityRuntime(client).serverEject.setState((state) => {
        const transactions = new Map(state.transactions)
        transactions.set("srv_1", { serverId: "srv_1" } as Parameters<typeof transactions.set>[1])
        return { ...state, transactions }
      })
    })
    expect(mocks.useServer).toHaveBeenLastCalledWith(null)
    view.unmount()
  })

  it("keeps DM list and friends presence active for focused /c/me tabs", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const registry = createCommunityDbRegistry(client, "u_1")
    const view = render(
      <QueryClientProvider client={client}>
        <CommunityDbProvider registry={registry}>
          <FocusedTabSubscriptions serverId={null} routeCommitted accountId="u_1" />
        </CommunityDbProvider>
      </QueryClientProvider>,
    )
    expect(view.container.innerHTML).toBe("")
    expect(mocks.useDms).toHaveBeenCalledTimes(1)
    expect(mocks.useFriendsPresence).toHaveBeenCalledWith(true)
    expect(mocks.useDmFollowingBots).toHaveBeenCalledWith(true)
    expect(mocks.useServerFollowingBots).not.toHaveBeenCalled()
    expect(mocks.usePresence).not.toHaveBeenCalled()
    view.unmount()
  })
})
