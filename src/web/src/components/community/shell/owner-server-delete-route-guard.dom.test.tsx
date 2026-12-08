import { createElement } from "react"
import { QueryClient } from "@tanstack/react-query"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityDbRegistry } from "@/lib/community-db/collections"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { render } from "@/test/react-dom-harness"

const mocks = vi.hoisted(() => ({
  pathname: "/c/channels/deleted/channel-1",
  completed: true,
  runEject: vi.fn(() => true),
  replace: vi.fn(),
  getQueryData: vi.fn(() => ({ servers: [{ id: "survivor" }] })),
  getQueryState: vi.fn(() => ({ status: "success", fetchStatus: "idle" })),
  subscribe: vi.fn(),
}))

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname,
  useRouter: () => ({ replace: mocks.replace }),
}))
vi.mock("@/hooks/community/use-servers", () => ({ useServers: () => ({ servers: [{ id: "survivor" }], isSuccess: true, isFetching: false }) }))
vi.mock("sonner", () => ({ toast: vi.fn() }))
vi.mock("@/contexts/community/current-user", () => ({
  useCurrentUser: () => ({ id: "viewer-1" }),
}))
vi.mock("@/lib/community/channels/eject-server", async (original) => ({
  ...await original<typeof import("@/lib/community/channels/eject-server")>(),
  consumeVoluntaryLeave: vi.fn(),
  isOwnerServerDeleteCompleted: () => mocks.completed,
  runAuthoritativeServerEject: mocks.runEject,
}))
vi.mock("@/lib/community/navigation/last-channel", () => ({ clearLastChannel: vi.fn() }))

import { OwnerServerDeleteRouteGuard } from "./owner-server-delete-route-guard"

function renderGuard() {
  const client = new QueryClient()
  const registry = createCommunityDbRegistry(client, "viewer-1")
  registry.runtime.serverEject.setState((state) => ({ ...state, flushedServerIds: new Set(mocks.completed ? ["deleted"] : []) }))
  return render(createElement(CommunityTestProvider, { client, userId: "viewer-1" }, createElement(OwnerServerDeleteRouteGuard)))
}

describe("OwnerServerDeleteRouteGuard", () => {
  beforeEach(() => {
    mocks.pathname = "/c/channels/deleted/channel-1"
    mocks.completed = true
    mocks.runEject.mockClear()
    mocks.getQueryData.mockClear()
    mocks.getQueryState.mockClear()
    mocks.subscribe.mockReset()
  })

  it("rechecks a completed native delete using the canonical rail projection", () => {
    renderGuard()

    expect(mocks.runEject).toHaveBeenCalledWith(expect.objectContaining({
      serverId: "deleted",
      servers: [{ id: "survivor" }],
      isSuccess: true,
      isFetching: false,
      routeHref: "/c/channels/deleted/channel-1",
    }))
    expect(mocks.subscribe).not.toHaveBeenCalled()
  })

  it("does not touch the server-list cache for ordinary routes", () => {
    mocks.completed = false
    renderGuard()

    expect(mocks.runEject).not.toHaveBeenCalled()
    expect(mocks.getQueryData).not.toHaveBeenCalled()
    expect(mocks.subscribe).not.toHaveBeenCalled()
  })
})
