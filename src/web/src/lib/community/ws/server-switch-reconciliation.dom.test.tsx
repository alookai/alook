import {
  capturedQueryClient,
  canonicalRegistry,
  cleanupCommunityWsHarness,
  getCapturedRuntime,
  getCommunityApiFetchMock,
  mountHook,
  resetCommunityWsHarness,
} from "../../../test/community-ws/test-harness"
import React, { type PropsWithChildren } from "react"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { act, renderHook, waitFor } from "@/test/react-dom-harness"
import { CommunityTestProvider } from "@/test/community-owner-fixture"
import { serverMembersReadFixture } from "@/test/community-resource-fixtures"
import { writeCommunityCollectionRows } from "@/lib/community-db/write"
import { useChannelFollowingBots, useServerFollowingBots } from "@/hooks/community/use-channel-following-bots"
import { useServerMembers } from "@/hooks/community/use-server-members"

beforeEach(resetCommunityWsHarness)
afterEach(cleanupCommunityWsHarness)

function wrapper() {
  return function ServerSwitchProvider({ children }: PropsWithChildren) {
    return (
      <CommunityTestProvider client={capturedQueryClient} registry={canonicalRegistry!} retainOwner>
        {children}
      </CommunityTestProvider>
    )
  }
}

describe("server-switch bot Running/Idle and profiles status reconciliation", () => {
  it("immediately reconciles following-bots Running/Idle and canonical profile status on return without refetching within the same server", async () => {
    const api = getCommunityApiFetchMock()
    let botRunning = false
    let serverFollowingCalls = 0
    let channelFollowingCalls = 0
    let serverMembersCalls = 0

    await writeCommunityCollectionRows(
      canonicalRegistry!,
      "channels",
      [
        {
          id: "ch_a1",
          serverId: "srv_a",
          categoryId: null,
          parentChannelId: null,
          parentMessageId: null,
          type: "text",
          name: "general",
          topic: "",
          position: 0,
          creatorId: "u_me",
          archived: false,
          muted: false,
          tags: [],
          pending: false,
          messageCount: 0,
          lastMessageAt: null,
          createdAt: "2026-12-07T00:00:00.000Z",
        },
        {
          id: "ch_a2",
          serverId: "srv_a",
          categoryId: null,
          parentChannelId: null,
          parentMessageId: null,
          type: "text",
          name: "random",
          topic: "",
          position: 1,
          creatorId: "u_me",
          archived: false,
          muted: false,
          tags: [],
          pending: false,
          messageCount: 0,
          lastMessageAt: null,
          createdAt: "2026-12-07T00:00:00.000Z",
        },
      ],
      (row) => row.id,
    )

    api.mockImplementation((async (rawPath: unknown) => {
      const path = String(rawPath)
      if (path === "/api/community/servers/srv_a/following-bots") {
        serverFollowingCalls++
        return {
          channels: {
            ch_a1: [{
              id: "bot_1",
              name: "Alli",
              discriminator: "0001",
              avatar: null,
              running: botRunning,
              lastActivityAt: "2026-12-07T10:00:00.000Z",
            }],
          },
        }
      }
      if (path === "/api/community/channels/ch_a1/following-bots") {
        channelFollowingCalls++
        return {
          bots: [{
            id: "bot_1",
            name: "Alli",
            discriminator: "0001",
            avatar: null,
            running: botRunning,
            lastActivityAt: "2026-12-07T10:00:00.000Z",
          }],
        }
      }
      if (path === "/api/community/servers/srv_a/members") {
        serverMembersCalls++
        return serverMembersReadFixture("srv_a", [{
          id: "mem_bot_1",
          userId: "bot_1",
          name: "Alli",
          discriminator: "0001",
          avatar: null,
          avatarVersion: 0,
          role: "member",
          status: "online",
          sub: "",
          statusEmoji: botRunning ? "⚡" : null,
          statusText: botRunning ? "Working on it" : "",
        }], { viewerId: canonicalRegistry!.accountId! })
      }
      if (path === "/api/community/users/me/read-state") {
        return { revision: 0, readStates: [] }
      }
      throw new Error(`Unexpected API fetch: ${path}`)
    }) as never)

    // Start focused on srv_a / ch_a1.
    getCapturedRuntime().ui.actions.setCurrentServerId("srv_a")
    getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_a1" })
    await mountHook({ viewerUserId: "u_me" })

    const surface = renderHook(
      ({ active }: { active: boolean }) => ({
        sidebar: useServerFollowingBots(active ? "srv_a" : null, active),
        channel: useChannelFollowingBots(active ? "ch_a1" : null, { enabled: active }),
        members: useServerMembers(active ? "srv_a" : null),
      }),
      { initialProps: { active: true }, wrapper: wrapper() },
    )

    await waitFor(() => {
      expect(surface.result.current.sidebar.ch_a1?.[0]?.running).toBe(false)
      expect(surface.result.current.channel.bots[0]?.running).toBe(false)
      expect(canonicalRegistry!.collections.profiles.get("bot_1")?.statusText).toBe("")
    })
    expect(serverFollowingCalls).toBe(1)
    expect(channelFollowingCalls).toBe(1)
    expect(serverMembersCalls).toBe(1)

    // Staying in srv_a while switching channels causes ZERO extra serverFollowingBots / members refetches.
    act(() => { getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_a2" }) })
    await act(async () => { await Promise.resolve() })
    expect(serverFollowingCalls).toBe(1)
    expect(serverMembersCalls).toBe(1)

    // Switch away to srv_b while bot_1 flips to Running in srv_a (unfocused, so no WS STATUS_UPDATE arrives).
    botRunning = true
    act(() => {
      surface.rerender({ active: false })
      getCapturedRuntime().ui.actions.setCurrentServerId("srv_b")
      getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_b1" })
    })

    // Switch back to srv_a within the 30s FOLLOWING_BOTS_STALE_MS window -> immediately reconciles!
    act(() => {
      getCapturedRuntime().ui.actions.setCurrentServerId("srv_a")
      getCapturedRuntime().ui.actions.subscribe({ channelId: "ch_a1" })
      surface.rerender({ active: true })
    })

    await waitFor(() => {
      expect(serverFollowingCalls).toBe(2)
      expect(channelFollowingCalls).toBe(2)
      expect(serverMembersCalls).toBe(2)
      expect(surface.result.current.sidebar.ch_a1?.[0]?.running).toBe(true)
      expect(surface.result.current.channel.bots[0]?.running).toBe(true)
      expect(canonicalRegistry!.collections.profiles.get("bot_1")).toMatchObject({
        statusEmoji: "⚡",
        statusText: "Working on it",
      })
    })
  })
})
