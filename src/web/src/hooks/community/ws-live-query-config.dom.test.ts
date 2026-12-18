import { serverMembersReadFixture, invitesReadFixture, serverRailResponseFixture } from "@/test/community-resource-fixtures"
import { createElement, type PropsWithChildren } from "react"
import type { QueryObserverOptions } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { renderHook, waitFor } from "@/test/react-dom-harness"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { communityKeys } from "@/lib/query-keys"
import { ApiError } from "@/lib/errors"
import { useChannelPresence, useInvites, usePresence } from "./use-server-panels"
import { useServer, useServers } from "./use-servers"
import { useServerMembers } from "./use-server-members"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({ apiFetch: api, toastApiError: vi.fn() }))
beforeEach(() => {
  api.mockImplementation(async (path: string) => {
    if (path.endsWith("/presence")) return { online: [], offline: [] }
    if (path.endsWith("/invites")) return invitesReadFixture("srv_1")
    if (path.includes("/members")) return serverMembersReadFixture("srv_1", [])
    if (path.endsWith("/categories")) return { categories: [] }
    if (path.endsWith("/channels")) return { channels: [] }
    return serverRailResponseFixture({ servers: [{ id: "srv_1", name: "Server", discriminator: "0001", ownerId: "viewer", role: "owner", memberId: "member-viewer", isOwner: true, icon: null }] })
  })
})

async function setup(hook: () => unknown) {
  const owner = await createCommunityQueryOwner()
  const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider, { client: owner.client, registry: owner.registry, retainOwner: true }, children)
  const view = renderHook(hook, { wrapper })
  return { ...owner, view }
}

describe("Native WS-live query options", () => {
  it.each([
    ["presence", () => usePresence("srv_1"), communityKeys.presence("srv_1")],
    ["channel presence", () => useChannelPresence("gdm_1", true), communityKeys.channelPresence("gdm_1")],
    ["server detail", () => useServer("srv_1"), communityKeys.server("srv_1")],
    ["member roster", () => useServerMembers("srv_1"), communityKeys.members("srv_1")],
    ["server rail", () => useServers(), communityKeys.servers()],
  ] as const)("pairs bounded freshness with reconnect refresh for %s", async (_name, hook, key) => {
    const owner = await setup(hook)
    await waitFor(() => {
      const resource = owner.client.getQueryCache().find({ queryKey: key })
      expect(resource?.state.status).toBe("success")
      if (!resource) throw new Error("Missing live query")
      const options = resource.options as QueryObserverOptions
      const staleTime = typeof options.staleTime === "function" ? options.staleTime(resource) : options.staleTime
      if (_name === "presence" || _name === "channel presence") {
        expect(staleTime).not.toBe(Infinity)
      } else {
        expect(staleTime).toBe(_name === "server detail" || _name === "server rail" ? 30_000 : Infinity)
      }
      expect(typeof options.refetchOnReconnect).toBe("function")
      const reconnect = options.refetchOnReconnect as (query: typeof resource) => boolean
      expect(reconnect(resource)).toBe(true)
      expect(reconnect({ state: { status: "error", error: new ApiError("Service Unavailable", 503) } } as typeof resource)).toBe(true)
      expect(reconnect({ state: { status: "error", error: new ApiError("Forbidden", 403) } } as typeof resource)).toBe(false)
      expect(reconnect({ state: { status: "error", error: new ApiError("Not Found", 404) } } as typeof resource)).toBe(false)
      expect(reconnect({ state: { status: "error", error: new DOMException("Aborted", "AbortError") } } as typeof resource)).toBe(false)
    })
  })

  it("keeps invite freshness finite on the physical Native Query", async () => {
    const owner = await setup(() => useInvites("srv_1", true))
    await waitFor(() => {
      const resource = owner.client.getQueryCache().find({ queryKey: communityKeys.invites("srv_1"), exact: true })
      expect(resource?.state.status).toBe("success")
      const options = resource?.options as QueryObserverOptions | undefined
      expect(options?.staleTime).toBe(60_000)
      expect(options?.staleTime).not.toBe(Infinity)
    })
  })
})
