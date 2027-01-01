import { createElement, type PropsWithChildren } from "react"
import { QueryClient } from "@tanstack/react-query"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { communityKeys } from "@/lib/query-keys"

const sdkMock = vi.hoisted(() => ({
  listMyPreferences: vi.fn(),
  getMyPreferences: vi.fn(),
  updateMyPreferences: vi.fn(),
}))
vi.mock("@/lib/alook-sdk", () => ({
  webSdk: {
    servers: sdkMock,
  },
}))

const toastMock = vi.hoisted(() => vi.fn())
const toastApiErrorMock = vi.hoisted(() => vi.fn())
vi.mock("sonner", () => ({ toast: toastMock }))
vi.mock("@/lib/api/client", () => ({ toastApiError: toastApiErrorMock }))

import { SERVER_ERROR_MAP } from "@/lib/community/servers/server-error-map"
import {
  useAllServerMyPreferences,
  useServerMyPreferences,
  useServerPrivacyMutation,
  useUpdateServerMyPreferences,
  type AllServerMyPreferencesResponse,
  type ServerMyPreferences,
} from "./use-server-preferences"

function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })
  const wrapper = ({ children }: PropsWithChildren) =>
    createElement(CommunityTestProvider, { client }, children)
  return { client, wrapper }
}

describe("useServerMyPreferences & useUpdateServerMyPreferences", () => {
  beforeEach(() => {
    sdkMock.listMyPreferences.mockReset()
    sdkMock.getMyPreferences.mockReset()
    sdkMock.updateMyPreferences.mockReset()
    toastMock.mockReset()
    toastApiErrorMock.mockReset()
  })

  it("loads server preferences including memberOwnedBotIds when enabled and skips when disabled", async () => {
    const { wrapper } = setup()
    sdkMock.getMyPreferences.mockResolvedValueOnce({
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: false,
      hideMyBots: true,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_a"],
    } satisfies ServerMyPreferences)

    const disabled = renderHook(() => useServerMyPreferences("srv_1", false), { wrapper })
    expect(disabled.result.current.fetchStatus).toBe("idle")
    expect(sdkMock.getMyPreferences).not.toHaveBeenCalled()

    const enabled = renderHook(() => useServerMyPreferences("srv_1", true), { wrapper })
    await waitFor(() => expect(enabled.result.current.data?.memberOwnedBotIds).toEqual(["bot_a"]))
    expect(sdkMock.getMyPreferences).toHaveBeenCalledWith(
      "srv_1",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )
  })

  it("loads batch server preferences and keeps both per-server and batch caches synced on PATCH", async () => {
    const { client, wrapper } = setup()
    const batchKey = communityKeys.allServerMyPreferences()
    const singleKey = communityKeys.serverMyPreferences("srv_1")

    const srvOther: ServerMyPreferences = {
      serverId: "srv_other",
      allowBotInPrivateWithoutOwner: false,
      hideMyBots: true,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: [],
    }
    let serverState: ServerMyPreferences[] = [
      {
        serverId: "srv_1",
        allowBotInPrivateWithoutOwner: false,
        hideMyBots: true,
        unattendedPrivateChannels: [],
        memberOwnedBotIds: ["bot_a", "bot_b"],
      },
      srvOther,
    ]
    sdkMock.listMyPreferences.mockImplementation(async () => ({ preferences: serverState }))

    const { result } = renderHook(
      () => ({
        all: useAllServerMyPreferences(true),
        update: useUpdateServerMyPreferences(),
      }),
      { wrapper },
    )
    await waitFor(() => expect(result.current.all.data?.preferences).toHaveLength(2))
    expect(sdkMock.listMyPreferences).toHaveBeenCalledWith(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    )

    client.setQueryData<ServerMyPreferences>(singleKey, serverState[0]!)

    sdkMock.updateMyPreferences.mockImplementationOnce(async () => {
      serverState = [
        {
          serverId: "srv_1",
          allowBotInPrivateWithoutOwner: true,
          hideMyBots: false,
          unattendedPrivateChannels: [],
          memberOwnedBotIds: ["bot_a", "bot_b"],
        },
        srvOther,
      ]
      return {
        serverId: "srv_1",
        allowBotInPrivateWithoutOwner: true,
        hideMyBots: false,
        joinedChannels: [],
      }
    })

    await act(async () => {
      await result.current.update.mutateAsync({
        serverId: "srv_1",
        allowBotInPrivateWithoutOwner: true,
        hideMyBots: false,
      })
    })

    expect(client.getQueryData<ServerMyPreferences>(singleKey)).toEqual(serverState[0])
    expect(client.getQueryData<AllServerMyPreferencesResponse>(batchKey)?.preferences).toEqual(serverState)

    // Updating a server not yet present in batch cache appends it cleanly.
    sdkMock.updateMyPreferences.mockImplementationOnce(async () => {
      serverState = [
        ...serverState,
        {
          serverId: "srv_2",
          allowBotInPrivateWithoutOwner: false,
          hideMyBots: false,
          unattendedPrivateChannels: [],
          memberOwnedBotIds: [],
        },
      ]
      return {
        serverId: "srv_2",
        allowBotInPrivateWithoutOwner: false,
        hideMyBots: false,
        joinedChannels: [],
      }
    })
    await act(async () => {
      await result.current.update.mutateAsync({ serverId: "srv_2", hideMyBots: false })
    })
    expect(client.getQueryData<AllServerMyPreferencesResponse>(batchKey)?.preferences).toHaveLength(3)
  })

  it("handles concurrent cross-server toggles via mutateAsync without locking switches or swallowing errors", async () => {
    const { wrapper } = setup()
    let resolveA!: (value: unknown) => void
    let rejectB!: (reason?: unknown) => void
    sdkMock.updateMyPreferences
      .mockImplementationOnce(() => new Promise((resolve) => { resolveA = resolve }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectB = reject }))

    const { result } = renderHook(() => useServerPrivacyMutation(), { wrapper })
    let promiseA!: Promise<unknown>
    let promiseB!: Promise<unknown>
    act(() => {
      promiseA = result.current.updatePrivacy({ serverId: "srv_a", hideMyBots: false })
      promiseB = result.current.updatePrivacy({ serverId: "srv_b", hideMyBots: true })
    })

    expect(result.current.isServerPending("srv_a")).toBe(true)
    expect(result.current.isServerPending("srv_b")).toBe(true)
    await waitFor(() => expect(sdkMock.updateMyPreferences).toHaveBeenCalledTimes(2))

    const boom = new Error("network failed")
    await act(async () => {
      rejectB(boom)
      await promiseB
    })
    expect(result.current.isServerPending("srv_b")).toBe(false)
    expect(result.current.isServerPending("srv_a")).toBe(true)
    expect(toastApiErrorMock).toHaveBeenCalledWith(boom, "Failed to update bot privacy", {
      map: SERVER_ERROR_MAP,
    })

    await act(async () => {
      resolveA({
        serverId: "srv_a",
        allowBotInPrivateWithoutOwner: false,
        hideMyBots: false,
        joinedChannels: [],
      })
      await promiseA
    })
    expect(result.current.isServerPending("srv_a")).toBe(false)
    expect(toastMock).toHaveBeenCalledWith("Bot privacy updated")

    // Overlapping toggles on the same server keep pending true until every request settles.
    let resolveFirst!: (value: unknown) => void
    let resolveSecond!: (value: unknown) => void
    sdkMock.updateMyPreferences
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve }))

    let firstSame!: Promise<unknown>
    let secondSame!: Promise<unknown>
    act(() => {
      firstSame = result.current.updatePrivacy({ serverId: "srv_a", hideMyBots: true })
      secondSame = result.current.updatePrivacy({
        serverId: "srv_a",
        allowBotInPrivateWithoutOwner: true,
      })
    })
    expect(result.current.isServerPending("srv_a")).toBe(true)
    await waitFor(() => expect(sdkMock.updateMyPreferences).toHaveBeenCalledTimes(4))

    await act(async () => {
      resolveFirst({
        serverId: "srv_a",
        allowBotInPrivateWithoutOwner: false,
        hideMyBots: true,
        joinedChannels: [],
      })
      await firstSame
    })
    expect(result.current.isServerPending("srv_a")).toBe(true)

    await act(async () => {
      resolveSecond({
        serverId: "srv_a",
        allowBotInPrivateWithoutOwner: true,
        hideMyBots: true,
        joinedChannels: [],
      })
      await secondSame
    })
    expect(result.current.isServerPending("srv_a")).toBe(false)
  })

  it("updates individual bot preferences cleanly in both caches and tracks concurrent per-bot pending states independently", async () => {
    const { client, wrapper } = setup()
    const singleKey = communityKeys.serverMyPreferences("srv_1")
    const batchKey = communityKeys.allServerMyPreferences()

    const initialServer: ServerMyPreferences = {
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: false,
      hideMyBots: true,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_a", "bot_b"],
      botPreferences: [
        { botId: "bot_a", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
        { botId: "bot_b", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
      ],
    }
    const otherServer: ServerMyPreferences = {
      serverId: "srv_other",
      allowBotInPrivateWithoutOwner: false,
      hideMyBots: true,
      unattendedPrivateChannels: [],
      memberOwnedBotIds: [],
      botPreferences: [],
    }
    client.setQueryData<ServerMyPreferences>(singleKey, initialServer)
    client.setQueryData<AllServerMyPreferencesResponse>(batchKey, {
      preferences: [initialServer, otherServer],
    })

    let resolveBotA!: (value: unknown) => void
    let rejectBotB!: (reason?: unknown) => void
    sdkMock.updateMyPreferences
      .mockImplementationOnce(() => new Promise((resolve) => { resolveBotA = resolve }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectBotB = reject }))

    const { result } = renderHook(() => useServerPrivacyMutation(), { wrapper })
    let pA!: Promise<unknown>
    let pB!: Promise<unknown>
    act(() => {
      pA = result.current.updatePrivacy({
        serverId: "srv_1",
        botId: "bot_a",
        hideMyBots: false,
        allowBotInPrivateWithoutOwner: true,
      })
      pB = result.current.updatePrivacy({
        serverId: "srv_1",
        botId: "bot_b",
        hideMyBots: false,
      })
    })
    expect(result.current.getPendingBotIds("srv_1")).toEqual(new Set(["bot_a", "bot_b"]))
    await waitFor(() => expect(sdkMock.updateMyPreferences).toHaveBeenCalledTimes(2))

    const boom = new Error("bot toggle failed")
    await act(async () => {
      rejectBotB(boom)
      await pB
    })
    expect(result.current.getPendingBotIds("srv_1")).toEqual(new Set(["bot_a"]))
    expect(toastApiErrorMock).toHaveBeenCalledWith(boom, "Failed to update bot privacy", {
      map: SERVER_ERROR_MAP,
    })

    await act(async () => {
      resolveBotA({
        serverId: "srv_1",
        hideMyBots: true,
        allowBotInPrivateWithoutOwner: false,
        joinedChannels: [],
        memberOwnedBotIds: ["bot_a", "bot_b"],
        botPreferences: [
          { botId: "bot_a", hideMyBots: false, allowBotInPrivateWithoutOwner: true },
          { botId: "bot_b", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
        ],
      })
      await pA
    })
    expect(result.current.getPendingBotIds("srv_1").size).toBe(0)
    expect(toastMock).toHaveBeenCalledWith("Bot privacy updated")

    const updatedSingle = client.getQueryData<ServerMyPreferences>(singleKey)
    expect(updatedSingle?.botPreferences).toEqual([
      { botId: "bot_a", hideMyBots: false, allowBotInPrivateWithoutOwner: true },
      { botId: "bot_b", hideMyBots: true, allowBotInPrivateWithoutOwner: false },
    ])
    const updatedBatch = client.getQueryData<AllServerMyPreferencesResponse>(batchKey)
    expect(updatedBatch?.preferences[0]?.botPreferences).toEqual(updatedSingle?.botPreferences)
    expect(updatedBatch?.preferences[1]).toEqual(otherServer)
  })

  it("sends botAccessMode in PATCH payload and syncs server & per-bot botAccessMode across both caches", async () => {
    const { client, wrapper } = setup()
    const singleKey = communityKeys.serverMyPreferences("srv_1")
    const batchKey = communityKeys.allServerMyPreferences()
    const initial: ServerMyPreferences = {
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: false,
      hideMyBots: true,
      botAccessMode: "read_write",
      unattendedPrivateChannels: [],
      memberOwnedBotIds: ["bot_a"],
      botPreferences: [
        { botId: "bot_a", hideMyBots: true, allowBotInPrivateWithoutOwner: false, botAccessMode: "read_write" },
      ],
    }
    client.setQueryData(singleKey, initial)
    client.setQueryData<AllServerMyPreferencesResponse>(batchKey, { preferences: [initial] })

    sdkMock.updateMyPreferences.mockResolvedValueOnce({
      serverId: "srv_1",
      allowBotInPrivateWithoutOwner: false,
      hideMyBots: true,
      botAccessMode: "read_only",
      joinedChannels: [],
      memberOwnedBotIds: ["bot_a"],
      botPreferences: [
        { botId: "bot_a", hideMyBots: true, allowBotInPrivateWithoutOwner: false, botAccessMode: "read_only" },
      ],
    })

    const { result } = renderHook(() => useUpdateServerMyPreferences(), { wrapper })
    await act(async () => {
      await result.current.mutateAsync({ serverId: "srv_1", botAccessMode: "read_only" })
    })

    expect(sdkMock.updateMyPreferences).toHaveBeenCalledWith(
      "srv_1",
      { botAccessMode: "read_only" },
      expect.anything(),
    )
    expect(client.getQueryData<ServerMyPreferences>(singleKey)?.botAccessMode).toBe("read_only")
    const batchPref = client.getQueryData<AllServerMyPreferencesResponse>(batchKey)?.preferences[0]
    expect(batchPref?.botPreferences?.[0]?.botAccessMode).toBe("read_only")
  })
})
