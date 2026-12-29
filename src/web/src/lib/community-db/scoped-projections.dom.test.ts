import React, { type ReactNode } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { channelResourceFixture, serverRailResponseFixture } from "@/test/community-resource-fixtures"
import { createCommunityDbRegistry } from "./collections"
import { useHomeRailAttentionProjection } from "./home-rail-projection"
import {
  CommunityDbProvider,
  useAttentionScopesByIds,
  useDmProjection,
  useServersByIds,
} from "./projections"
import { canonicalChannelMembershipRow, canonicalChannelRow, profileSchema, type AttentionScopeRow } from "./schema"
import { ingestServers } from "./sync"
import { writeCommunityCollectionRows } from "./write"

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function createHarness() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const registry = createCommunityDbRegistry(client, "viewer")
  cleanups.push(async () => {
    await registry.cleanup()
    client.clear()
  })
  await registry.preload()
  const wrapper = ({ children }: { children: ReactNode }) =>
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(CommunityDbProvider, { registry }, children),
    )
  return { registry, wrapper }
}

describe("scoped community-db projections", () => {
  it("useServersByIds returns only requested servers and respects enabled=false", async () => {
    const { registry, wrapper } = await createHarness()
    ingestServers(registry, serverRailResponseFixture({
      servers: [
        { id: "s1", name: "Alpha", initial: "A", active: false, unread: false, mentions: 0 },
        { id: "s2", name: "Beta", initial: "B", active: false, unread: false, mentions: 0 },
      ],
    }))

    const { result, rerender, unmount } = renderHook(
      ({ ids, enabled }: { ids: readonly string[]; enabled: boolean }) => useServersByIds(ids, enabled),
      { wrapper, initialProps: { ids: ["s1"] as readonly string[], enabled: true } },
    )
    cleanups.push(() => unmount())

    await waitFor(() => {
      expect(result.current.get("s1")?.name).toBe("Alpha")
    })
    expect(result.current.has("s2")).toBe(false)

    rerender({ ids: ["s1"], enabled: false })
    expect(result.current.size).toBe(0)
  })

  it("useAttentionScopesByIds filters to requested scope IDs and respects enabled=false", async () => {
    const { registry, wrapper } = await createHarness()
    const rows: AttentionScopeRow[] = [
      {
        scopeId: "ch-1",
        channelId: "ch-1",
        serverId: "s1",
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 2,
        lastAttentionSeq: 2,
        attentionCount: 1,
      },
      {
        scopeId: "ch-2",
        channelId: "ch-2",
        serverId: "s1",
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 5,
        lastAttentionSeq: null,
        attentionCount: 0,
      },
    ]
    await writeCommunityCollectionRows(registry, "attentionScopes", rows, (r) => r.scopeId)

    const { result, rerender, unmount } = renderHook(
      ({ ids, enabled }: { ids: readonly string[]; enabled: boolean }) => useAttentionScopesByIds(ids, enabled),
      { wrapper, initialProps: { ids: ["ch-1"] as readonly string[], enabled: true } },
    )
    cleanups.push(() => unmount())

    await waitFor(() => {
      expect(result.current.get("ch-1")?.attentionCount).toBe(1)
    })
    expect(result.current.has("ch-2")).toBe(false)

    rerender({ ids: ["ch-1"], enabled: false })
    expect(result.current.size).toBe(0)
  })

  it("useDmProjection supports scoped channelIds, includeAttention=false, and enabled=false", async () => {
    const { registry, wrapper } = await createHarness()
    await writeCommunityCollectionRows(
      registry,
      "channels",
      [
        canonicalChannelRow(channelResourceFixture({
          id: "dm-1",
          type: "dm",
          serverId: null,
          name: "",
          lastMessageAt: "2026-12-29T10:00:00.000Z",
        })),
        canonicalChannelRow(channelResourceFixture({
          id: "dm-2",
          type: "dm",
          serverId: null,
          name: "",
          lastMessageAt: "2026-12-29T09:00:00.000Z",
        })),
        canonicalChannelRow({
          ...channelResourceFixture({
            id: "gdm-1",
            type: "group_dm",
            serverId: null,
            name: "Core Squad",
            createdAt: "2026-12-29T08:00:00.000Z",
          }),
          memberCount: 2,
        }),
      ],
      (r) => r.id,
    )
    await writeCommunityCollectionRows(
      registry,
      "channelMemberships",
      [
        canonicalChannelMembershipRow("dm-1", "viewer", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("dm-1", "u-ada", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("dm-2", "viewer", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("dm-2", "u-lin", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("gdm-1", "viewer", "access", { source: "explicit" }),
        canonicalChannelMembershipRow("gdm-1", "u-ada", "access", { source: "explicit" }),
      ],
      (r) => r.id,
    )
    await writeCommunityCollectionRows(
      registry,
      "profiles",
      [
        profileSchema.parse({
          id: "viewer",
          name: "Viewer",
          discriminator: "0001",
          avatar: "V",
          avatarVersion: 0,
          kind: "human",
          presence: "online",
        }),
        profileSchema.parse({
          id: "u-ada",
          name: "Ada",
          discriminator: "0002",
          avatar: "A",
          avatarVersion: 0,
          kind: "human",
          presence: "online",
        }),
        profileSchema.parse({
          id: "u-lin",
          name: "Lin",
          discriminator: "0003",
          avatar: "L",
          avatarVersion: 0,
          kind: "human",
          presence: "offline",
        }),
      ],
      (r) => r.id,
    )
    await writeCommunityCollectionRows(
      registry,
      "attentionScopes",
      [{
        scopeId: "dm-1",
        channelId: "dm-1",
        serverId: null,
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 4,
        lastAttentionSeq: null,
        attentionCount: 0,
      }],
      (r) => r.scopeId,
    )

    const { result, rerender, unmount } = renderHook(
      (props: { channelIds?: readonly string[]; includeAttention?: boolean; enabled?: boolean }) =>
        useDmProjection({ includePresence: false, ...props }),
      {
        wrapper,
        initialProps: {
          channelIds: ["dm-1", "gdm-1"] as readonly string[],
          includeAttention: false,
          enabled: true,
        },
      },
    )
    cleanups.push(() => unmount())

    await waitFor(() => {
      expect(result.current?.map((dm) => dm.id)).toEqual(["dm-1", "gdm-1"])
    })
    expect(result.current?.[0]?.unread).toBe(false)
    expect(result.current?.[1]?.name).toBe("Core Squad")

    rerender({ channelIds: ["dm-1"], includeAttention: true, enabled: true })
    await waitFor(() => {
      expect(result.current?.[0]?.unread).toBe(true)
    })

    rerender({ channelIds: ["dm-1"], includeAttention: false, enabled: false })
    expect(result.current).toBeUndefined()
  })

  it("useHomeRailAttentionProjection respects enabled=false and projects DM unread when enabled=true", async () => {
    const { registry, wrapper } = await createHarness()
    await writeCommunityCollectionRows(
      registry,
      "attentionScopes",
      [{
        scopeId: "dm-1",
        channelId: "dm-1",
        serverId: null,
        parentChannelId: null,
        ordinaryUnread: true,
        lastUnreadSeq: 3,
        lastAttentionSeq: 3,
        attentionCount: 2,
      }],
      (r) => r.scopeId,
    )

    const { result, rerender, unmount } = renderHook(
      ({ enabled }: { enabled: boolean }) => useHomeRailAttentionProjection(enabled),
      { wrapper, initialProps: { enabled: false } },
    )
    cleanups.push(() => unmount())
    expect(result.current).toEqual({ unread: false, count: 0 })

    act(() => {
      rerender({ enabled: true })
    })
    await waitFor(() => {
      expect(result.current).toEqual({ unread: true, count: 2 })
    })
  })
})
