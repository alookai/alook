import { channelResourceFixture, fullResourceBundleFixture, messageResourceFixture, resourceBundleFixture, serverResourceFixture } from "@/test/community-resource-fixtures"
import { createElement, type PropsWithChildren } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { communityKeys } from "@/lib/query-keys"
import { useForumTags, usePins, useThreads } from "./use-channel-panels"
import { usePinMessage, useUnpinMessage } from "./mutations/message-memberships"
import { createCommunityQueryOwner } from "@/test/community-query-owner"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { ingestMessages } from "@/lib/community-db/sync"
import * as projections from "@/lib/community-db/projections"

const api = vi.hoisted(() => vi.fn())
vi.mock("@/lib/api/client", () => ({ apiFetch: api, toastApiError: vi.fn() }))

describe("usePins", () => {
  it("keeps a nonempty ID window pending while its canonical bodies are not projected", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    owner.client.setQueryData(communityKeys.pins("c1"), { pins: [{ id: "saved" }] })
    api.mockReset().mockImplementation(() => new Promise(() => {}))
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider,
      { client: owner.client, registry: owner.registry, userId: "viewer", retainOwner: true }, children)
    const rendered = renderHook(() => usePins("c1"), { wrapper })
    await waitFor(() => expect(rendered.result.current.canonicalPending).toBe(true))
    expect(rendered.result.current.pins).toEqual([])
    act(() => ingestMessages(owner.registry, "c1", [messageResourceFixture({ id: "saved", channelId: "c1", content: "Saved body" })]))
    await waitFor(() => expect(rendered.result.current.pins.map(row => row.content)).toEqual(["Saved body"]))
    expect(rendered.result.current.canonicalPending).toBe(false)
    rendered.unmount()
  })

  it("includes the same-channel pending pin in the bounded native message selection", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    ingestMessages(owner.registry, "c1", [messageResourceFixture({ id: "pending", channelId: "c1", content: "Pinned body" })])
    ingestMessages(owner.registry, "foreign", [messageResourceFixture({ id: "foreign", channelId: "foreign", content: "Foreign body" })])
    let resolve!: () => void
    api.mockReset().mockImplementation((_path: string, options: { method?: string }) => options.method === "POST"
      ? new Promise<void>((done) => { resolve = done }) : Promise.resolve({ pins: [], resources: resourceBundleFixture() }))
    const subscription = vi.spyOn(projections, "useCanonicalMessagesById")
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider,
      { client: owner.client, registry: owner.registry, userId: "viewer", retainOwner: true }, children)
    const rendered = renderHook(() => ({ pins: usePins("c1"), pin: usePinMessage() }), { wrapper })
    try {
      await waitFor(() => expect(rendered.result.current.pins.isSuccess).toBe(true))
      expect(rendered.result.current.pins.pins).toEqual([])
      let request!: Promise<unknown>
      act(() => { request = rendered.result.current.pin.mutateAsync({ channelId: "c1", messageId: "pending" }) })
      await waitFor(() => expect(rendered.result.current.pins.pins.map((row) => row.id)).toEqual(["pending"]))
      expect(subscription).toHaveBeenCalledWith(["pending"])
      expect(owner.registry.collections.messages.size).toBe(2)
      expect(owner.registry.collections.messages.get("foreign")?.content).toBe("Foreign body")
      await act(async () => { resolve(); await request })
    } finally { rendered.unmount(); subscription.mockRestore() }
  })
  it("exposes a stable empty list while the query is disabled", async () => {
    const queryClient = new QueryClient()
    const wrapper = ({ children }: PropsWithChildren) => createElement(
      QueryClientProvider,
      { client: queryClient },
      children,
    )
    const rendered = renderHook(() => usePins(null), { wrapper })

    expect(rendered.result.current.pins).toEqual([])
    expect(renderHook(() => useThreads(null), { wrapper }).result.current.threads).toEqual([])
    const disabledPins = queryClient.getQueryCache().find({
      queryKey: communityKeys.pins("__none__"),
    })?.options.queryFn
    const disabledThreads = queryClient.getQueryCache().find({
      queryKey: communityKeys.threads("__none__"),
    })?.options.queryFn
    expect(disabledPins).toBeTypeOf("function")
    expect(disabledThreads).toBeTypeOf("function")
    if (typeof disabledPins !== "function" || typeof disabledThreads !== "function") {
      throw new Error("Expected disabled queryFn functions")
    }
    await expect(disabledPins({} as never)).rejects.toThrow("disabled")
    await expect(disabledThreads({} as never)).rejects.toThrow("disabled")
    rendered.unmount()
  })

  it("reuses live observed pins and forum tags across warm remounts past 5s while refetching observed=false cold restores and invalidated caches", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    const oldUpdatedAt = Date.now() - 60_000
    owner.client.setQueryData(communityKeys.pins("c1"), { pins: [], observed: true }, { updatedAt: oldUpdatedAt })
    owner.client.setQueryData(communityKeys.pins("c_restored"), { pins: [], observed: false }, { updatedAt: oldUpdatedAt })
    owner.client.setQueryData(communityKeys.forumTags("f1"), { tags: ["bug"], observed: true }, { updatedAt: oldUpdatedAt })
    owner.client.setQueryData(communityKeys.forumTags("f_restored"), { tags: ["stale"], observed: false }, { updatedAt: oldUpdatedAt })
    api.mockReset().mockImplementation((path: string) => {
      if (path.endsWith("/messages/tags")) return Promise.resolve({ tags: ["fresh"] })
      if (path.endsWith("/pins")) return Promise.resolve({ pins: [], resources: resourceBundleFixture() })
      throw new Error(`Unexpected fetch: ${path}`)
    })
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider,
      { client: owner.client, registry: owner.registry, userId: "viewer", retainOwner: true }, children)

    const warm = renderHook(() => ({
      pins: usePins("c1"),
      tags: useForumTags("f1", true),
    }), { wrapper })
    await act(async () => { await Promise.resolve() })
    expect(api).not.toHaveBeenCalled()
    warm.unmount()

    const restoredTags = renderHook(() => useForumTags("f_restored", true), { wrapper })
    await waitFor(() => expect(restoredTags.result.current.data).toEqual({ tags: ["fresh"], observed: true }))
    expect(api).toHaveBeenCalledWith("/api/community/channels/f_restored/messages/tags", expect.anything())
    restoredTags.unmount()

    const restoredPins = renderHook(() => usePins("c_restored"), { wrapper })
    await waitFor(() => expect(restoredPins.result.current.data).toEqual({ pins: [], observed: true }))
    expect(api).toHaveBeenCalledWith("/api/community/channels/c_restored/pins", expect.anything())
    restoredPins.unmount()

    await owner.client.invalidateQueries({ queryKey: communityKeys.pins("c1"), exact: true, refetchType: "none" })
    const invalidatedPins = renderHook(() => usePins("c1"), { wrapper })
    await waitFor(() => expect(api).toHaveBeenCalledWith("/api/community/channels/c1/pins", expect.anything()))
    invalidatedPins.unmount()
  })

  it("exposes seeded pinnedIds synchronously before /pins resolves without polluting communityKeys.pins, then clears seed on hydration", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    owner.client.setQueryData(communityKeys.pinnedIdsSeed("c_seeded"), ["m1", "m2"])
    let resolvePins!: (value: { pins: Array<{ id: string }>; resources: ReturnType<typeof resourceBundleFixture> }) => void
    api.mockReset().mockImplementation(() => new Promise((resolve) => { resolvePins = resolve }))
    const wrapper = ({ children }: PropsWithChildren) => createElement(CommunityTestProvider,
      { client: owner.client, registry: owner.registry, userId: "viewer", retainOwner: true }, children)

    const rendered = renderHook(() => usePins("c_seeded"), { wrapper })
    // Frame 1: pinnedIds reflects seeded IDs immediately while full pins query stays cleanly pending (no partial stubs)
    expect(rendered.result.current.pinnedIds).toEqual(["m1", "m2"])
    expect(rendered.result.current.data).toBeUndefined()
    expect(rendered.result.current.pins).toEqual([])
    expect(owner.client.getQueryData(communityKeys.pins("c_seeded"))).toBeUndefined()

    // Resolving /pins clears the temporary seed and switches pinnedIds + pins to the authoritative payload
    await waitFor(() => expect(resolvePins).toBeTypeOf("function"))
    const m1 = messageResourceFixture({ id: "m1", channelId: "c_seeded", authorId: "u1", content: "Pinned m1" })
    await act(async () => {
      resolvePins({
        pins: [{ id: "m1" }],
        resources: fullResourceBundleFixture("viewer", [serverResourceFixture({ id: "s1" })], [channelResourceFixture({ id: "c_seeded" })], [m1]),
      })
    })
    await waitFor(() => expect(rendered.result.current.data).toEqual({ pins: [{ id: "m1" }], observed: true }))
    expect(owner.client.getQueryData(communityKeys.pinnedIdsSeed("c_seeded"))).toBeUndefined()
    expect(rendered.result.current.pinnedIds).toEqual(["m1"])
    expect(rendered.result.current.pins.map((row) => row.id)).toEqual(["m1"])
    rendered.unmount()
  })

  it("prepends newly pinned messages to the front to match descending server pin order", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    ingestMessages(owner.registry, "c_order", [
      messageResourceFixture({ id: "older_pin", channelId: "c_order", content: "Older pin" }),
      messageResourceFixture({ id: "newer_pin", channelId: "c_order", content: "Newer pin" }),
    ])
    owner.client.setQueryData(communityKeys.pins("c_order"), { pins: [{ id: "older_pin" }], observed: true })
    let resolvePin!: () => void
    api.mockReset().mockImplementation((_path: string, options: { method?: string }) => (
      options.method === "POST"
        ? new Promise<void>((resolve) => { resolvePin = resolve })
        : Promise.resolve({ pins: [{ id: "newer_pin" }, { id: "older_pin" }], resources: resourceBundleFixture() })
    ))
    const wrapper = ({ children }: PropsWithChildren) => createElement(
      CommunityTestProvider,
      { client: owner.client, registry: owner.registry, userId: "viewer", retainOwner: true },
      children,
    )
    const rendered = renderHook(() => ({
      pins: usePins("c_order"),
      pin: usePinMessage(),
      unpin: useUnpinMessage(),
    }), { wrapper })
    try {
      expect(rendered.result.current.pins.pins.map((row) => row.id)).toEqual(["older_pin"])
      let pending!: Promise<unknown>
      act(() => {
        pending = rendered.result.current.pin.mutateAsync({
          channelId: "c_order",
          messageId: "newer_pin",
        })
      })
      await waitFor(() => {
        expect(rendered.result.current.pins.pins.map((row) => row.id)).toEqual([
          "newer_pin",
          "older_pin",
        ])
      })
      await act(async () => {
        resolvePin()
        await pending
      })
      expect(rendered.result.current.pins.pins.map((row) => row.id)).toEqual([
        "newer_pin",
        "older_pin",
      ])

      let resolveUnpin!: () => void
      api.mockReset().mockImplementation((_path: string, options: { method?: string }) => (
        options.method === "DELETE"
          ? new Promise<void>((resolve) => {
              resolveUnpin = resolve
            })
          : Promise.resolve({ pins: [{ id: "older_pin" }], resources: resourceBundleFixture() })
      ))
      let pendingUnpin!: Promise<unknown>
      act(() => {
        pendingUnpin = rendered.result.current.unpin.mutateAsync({
          channelId: "c_order",
          messageId: "newer_pin",
        })
      })
      await waitFor(() => {
        expect(rendered.result.current.pins.pins.map((row) => row.id)).toEqual(["older_pin"])
      })
      await act(async () => {
        resolveUnpin()
        await pendingUnpin
      })
      expect(rendered.result.current.pins.pins.map((row) => row.id)).toEqual(["older_pin"])
    } finally {
      rendered.unmount()
    }
  })

  it("applies pending pin and unpin commands onto seeded pinnedIds before /pins hydrates", async () => {
    const owner = await createCommunityQueryOwner("viewer")
    owner.client.setQueryData(communityKeys.pinnedIdsSeed("c_seed_mut"), ["m1", "m2"])
    let resolvePin!: () => void
    let resolveUnpin!: () => void
    api.mockReset().mockImplementation((_path: string, options: { method?: string }) => {
      if (options.method === "POST") {
        return new Promise<void>((resolve) => {
          resolvePin = resolve
        })
      }
      if (options.method === "DELETE") {
        return new Promise<void>((resolve) => {
          resolveUnpin = resolve
        })
      }
      return new Promise(() => {})
    })
    const wrapper = ({ children }: PropsWithChildren) => createElement(
      CommunityTestProvider,
      { client: owner.client, registry: owner.registry, userId: "viewer", retainOwner: true },
      children,
    )
    const rendered = renderHook(() => ({
      pins: usePins("c_seed_mut"),
      pin: usePinMessage(),
      unpin: useUnpinMessage(),
    }), { wrapper })
    try {
      expect(rendered.result.current.pins.pinnedIds).toEqual(["m1", "m2"])
      let pendingPin!: Promise<unknown>
      act(() => {
        pendingPin = rendered.result.current.pin.mutateAsync({
          channelId: "c_seed_mut",
          messageId: "m3",
        })
      })
      await waitFor(() => {
        expect(rendered.result.current.pins.pinnedIds).toEqual(["m3", "m1", "m2"])
      })
      await act(async () => {
        resolvePin()
        await pendingPin
      })

      let pendingUnpin!: Promise<unknown>
      act(() => {
        pendingUnpin = rendered.result.current.unpin.mutateAsync({
          channelId: "c_seed_mut",
          messageId: "m1",
        })
      })
      await waitFor(() => {
        expect(rendered.result.current.pins.pinnedIds).toEqual(["m2"])
      })
      await act(async () => {
        resolveUnpin()
        await pendingUnpin
      })
    } finally {
      rendered.unmount()
    }
  })
})
