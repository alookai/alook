import { createElement, type PropsWithChildren } from "react"
import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { communityKeys } from "@/lib/query-keys"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({
  apiFetch: apiFetchMock,
}))

import {
  useServerMyPreferences,
  useUpdateServerMyPreferences,
  type ServerMyPreferences,
} from "./use-server-preferences"

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(CommunityTestProvider, { client }, children)
  return { client, wrapper }
}

describe("useServerMyPreferences & useUpdateServerMyPreferences", () => {
  beforeEach(() => {
    apiFetchMock.mockReset()
  })

  it("loads server preferences including memberOwnedBotIds when enabled and skips when disabled", async () => {
    const { wrapper } = setup()
    apiFetchMock.mockResolvedValueOnce({
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: false,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_a"],
    } satisfies ServerMyPreferences)

    const disabled = renderHook(() => useServerMyPreferences("srv_1", false), { wrapper })
    expect(disabled.result.current.fetchStatus).toBe("idle")
    expect(apiFetchMock).not.toHaveBeenCalled()

    const enabled = renderHook(() => useServerMyPreferences("srv_1", true), { wrapper })
    await waitFor(() => expect(enabled.result.current.data?.memberOwnedBotIds).toEqual(["bot_a"]))
    expect(apiFetchMock).toHaveBeenCalledWith(
      "/api/community/servers/srv_1/my-preferences",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
  })

  it("preserves cached memberOwnedBotIds when PATCH updates bot privacy", async () => {
    const { client, wrapper } = setup()
    const key = communityKeys.serverMyPreferences("srv_1")
    client.setQueryData<ServerMyPreferences>(key, {
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: false,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_a", "bot_b"],
    })

    apiFetchMock.mockResolvedValueOnce({
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: true,
      joinedChannels: [],
    })

    const { result } = renderHook(() => useUpdateServerMyPreferences(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({
        serverId: "srv_1",
        allowBotInPrivateWithoutOwner: true,
      })
    })

    const cached = client.getQueryData<ServerMyPreferences>(key)
    expect(cached).toEqual({
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: true,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_a", "bot_b"],
    })
  })
})
