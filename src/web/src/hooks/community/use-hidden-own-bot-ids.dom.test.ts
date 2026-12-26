import { createElement, type PropsWithChildren } from "react"
import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { communityKeys } from "@/lib/query-keys"
import type { BotsResourceResponse } from "@/lib/community/bots/bots"
import type { ServerMyPreferences } from "./use-server-preferences"

const apiFetchMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({
  apiFetch: apiFetchMock,
}))

import { useHiddenOwnBotIds } from "./use-hidden-own-bot-ids"

async function setup(bots: BotsResourceResponse["bots"] = []) {
  const { client, registry } = await createCommunityQueryOwner("owner_1", {
    defaultOptions: { queries: { retry: false } },
  })
  client.setQueryData<BotsResourceResponse>(communityKeys.bots(), {
    bots,
    observed: true,
    source: "network",
  })
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(CommunityTestProvider, { client, registry, retainOwner: true }, children)
  return { client, wrapper }
}

const OWNED_BOT = {
  id: "bot_alli",
  machineId: "m_1",
  runtime: "claude",
  modelName: "claude-opus-4-6",
  reasoningEffort: null,
  runtimeConfigRevision: 1,
}

describe("useHiddenOwnBotIds", () => {
  beforeEach(() => {
    apiFetchMock.mockReset()
  })

  it("returns an empty set outside a server and makes zero preference requests", async () => {
    const { wrapper } = await setup([OWNED_BOT])
    const { result } = renderHook(() => useHiddenOwnBotIds(null), { wrapper })

    expect(result.current.size).toBe(0)
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it("returns an empty set and skips /my-preferences when viewer owns zero bots", async () => {
    const { wrapper } = await setup([])
    const { result } = renderHook(() => useHiddenOwnBotIds("srv_1"), { wrapper })

    expect(result.current.size).toBe(0)
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it("returns an empty set while preferences are loading and when hideMyBots is false", async () => {
    const { client, wrapper } = await setup([OWNED_BOT])
    let resolvePrefs!: (value: ServerMyPreferences) => void
    apiFetchMock.mockImplementationOnce(
      () => new Promise<ServerMyPreferences>((resolve) => { resolvePrefs = resolve }),
    )

    const { result } = renderHook(() => useHiddenOwnBotIds("srv_1"), { wrapper })
    expect(result.current.size).toBe(0)

    await act(async () => {
      resolvePrefs({
        serverId: "srv_1",
        allowBotInPrivateWithoutOwner: false,
        hideMyBots: false,
        unattendedPrivateChannels: [],
        memberOwnedBotIds: ["bot_alli"],
      })
    })
    await waitFor(() =>
      expect(client.getQueryData<ServerMyPreferences>(communityKeys.serverMyPreferences("srv_1"))?.hideMyBots).toBe(false),
    )
    expect(result.current.size).toBe(0)
  })

  it("returns only viewer owned bot IDs when hideMyBots is true and reacts live to preference toggles", async () => {
    const { client, wrapper } = await setup([OWNED_BOT])
    apiFetchMock.mockResolvedValueOnce({
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: false,
      hideMyBots: true,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_alli"],
    } satisfies ServerMyPreferences)

    const { result } = renderHook(() => useHiddenOwnBotIds("srv_1"), { wrapper })

    await waitFor(() => expect(result.current.has("bot_alli")).toBe(true))
    expect(result.current.has("other_bot")).toBe(false)
    expect(result.current.has("human_user")).toBe(false)
    expect(apiFetchMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      client.setQueryData<ServerMyPreferences>(communityKeys.serverMyPreferences("srv_1"), {
        serverId: "srv_1",
        allowBotInPrivateWithoutOwner: false,
        hideMyBots: false,
        unattendedPrivateChannels: [],
        memberOwnedBotIds: ["bot_alli"],
      })
    })
    await waitFor(() => expect(result.current.size).toBe(0))
  })

  it("returns an empty set safely when rendered without a QueryClientProvider", () => {
    const { result } = renderHook(() => useHiddenOwnBotIds("srv_1"))
    expect(result.current.size).toBe(0)
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it("returns an empty set safely when QueryClient has no live registry", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const wrapper = ({ children }: PropsWithChildren) =>
      createElement(CommunityTestProvider, { client }, children)
    const { result } = renderHook(() => useHiddenOwnBotIds("srv_1"), { wrapper })
    expect(result.current.size).toBe(0)
    expect(apiFetchMock).not.toHaveBeenCalled()
  })

  it("honors per-bot botPreferences in a mixed server and returns only hidden owned bot IDs", async () => {
    const secondBot = { ...OWNED_BOT, id: "bot_evan" }
    const { wrapper } = await setup([OWNED_BOT, secondBot])
    apiFetchMock.mockResolvedValueOnce({
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: false,
      hideMyBots: true,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_alli", "bot_evan"],
      botPreferences: [
        { botId: "bot_alli", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
        { botId: "bot_evan", hideMyBots: false, allowBotInPrivateWithoutOwner: true },
      ],
    } satisfies ServerMyPreferences)

    const { result } = renderHook(() => useHiddenOwnBotIds("srv_1"), { wrapper })
    await waitFor(() => expect(result.current.has("bot_alli")).toBe(true))
    expect(result.current.has("bot_evan")).toBe(false)
    expect(result.current.size).toBe(1)
  })
})
