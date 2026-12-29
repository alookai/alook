import { StrictMode } from "react"
import { render, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AttentionScopeRow } from "@/lib/community-db/schema"

const mocks = vi.hoisted(() => ({
  isDesktop: vi.fn(() => true),
  isMobile: vi.fn(() => false),
  useOptionalAttentionScopes: vi.fn(
    (_enabled?: boolean): readonly AttentionScopeRow[] | undefined => undefined,
  ),
  syncNativeUnreadBadge: vi.fn(async () => undefined),
  clearNativeUnreadBadge: vi.fn(async () => undefined),
}))

vi.mock("@alook/shared", () => ({
  isDesktop: mocks.isDesktop,
  isMobile: mocks.isMobile,
}))

vi.mock("@/lib/community-db/projections", () => ({
  useOptionalAttentionScopes: mocks.useOptionalAttentionScopes,
}))

vi.mock("@/lib/community/notifications/native-unread-badge", () => ({
  syncNativeUnreadBadge: mocks.syncNativeUnreadBadge,
  clearNativeUnreadBadge: mocks.clearNativeUnreadBadge,
}))

import { useNativeUnreadBadge } from "./use-native-unread-badge"

function Harness({ viewerUserId }: { viewerUserId: string | null }) {
  useNativeUnreadBadge(viewerUserId)
  return null
}

function makeScope(overrides: Partial<AttentionScopeRow>): AttentionScopeRow {
  return {
    scopeId: "scope_1",
    channelId: "scope_1",
    serverId: null,
    parentChannelId: null,
    ordinaryUnread: false,
    passiveUnread: false,
    lastUnreadSeq: 1,
    unreadCount: 0,
    lastAttentionSeq: null,
    attentionCount: 0,
    ...overrides,
  }
}

describe("useNativeUnreadBadge", () => {
  beforeEach(() => {
    mocks.isDesktop.mockReset().mockReturnValue(true)
    mocks.isMobile.mockReset().mockReturnValue(false)
    mocks.useOptionalAttentionScopes.mockReset().mockReturnValue(undefined)
    mocks.syncNativeUnreadBadge.mockReset().mockResolvedValue(undefined)
    mocks.clearNativeUnreadBadge.mockReset().mockResolvedValue(undefined)
  })

  it("skips syncing while attentionScopes is unhydrated, then syncs once hydrated", async () => {
    const view = render(<Harness viewerUserId="user_1" />)
    expect(mocks.useOptionalAttentionScopes).toHaveBeenCalledWith(true)
    expect(mocks.syncNativeUnreadBadge).not.toHaveBeenCalled()
    expect(mocks.clearNativeUnreadBadge).not.toHaveBeenCalled()

    mocks.useOptionalAttentionScopes.mockReturnValue([
      makeScope({ scopeId: "dm_1", channelId: "dm_1", ordinaryUnread: true, unreadCount: 3 }),
      makeScope({ scopeId: "ch_1", channelId: "ch_1", serverId: "srv_1", attentionCount: 2 }),
      makeScope({
        scopeId: "ch_muted",
        channelId: "ch_muted",
        serverId: "srv_2",
        ordinaryUnread: false,
        passiveUnread: true,
        attentionCount: 0,
      }),
    ])
    view.rerender(<Harness viewerUserId="user_1" />)
    await waitFor(() => {
      expect(mocks.syncNativeUnreadBadge).toHaveBeenCalledTimes(1)
      expect(mocks.syncNativeUnreadBadge).toHaveBeenLastCalledWith({ count: 5, hasUnread: true })
    })

    // Unmuted server channel without mentions -> red dot only.
    mocks.useOptionalAttentionScopes.mockReturnValue([
      makeScope({ scopeId: "ch_2", channelId: "ch_2", serverId: "srv_1", ordinaryUnread: true }),
    ])
    view.rerender(<Harness viewerUserId="user_1" />)
    await waitFor(() => {
      expect(mocks.syncNativeUnreadBadge).toHaveBeenLastCalledWith({ count: 0, hasUnread: true })
    })

    // Hydrated all-read -> clears to 0 / false.
    mocks.useOptionalAttentionScopes.mockReturnValue([])
    view.rerender(<Harness viewerUserId="user_1" />)
    await waitFor(() => {
      expect(mocks.syncNativeUnreadBadge).toHaveBeenLastCalledWith({ count: 0, hasUnread: false })
    })

    // Signed-in viewer transitions to null -> explicit logout clear.
    view.rerender(<Harness viewerUserId={null} />)
    await waitFor(() => {
      expect(mocks.clearNativeUnreadBadge).toHaveBeenCalledTimes(1)
    })

    // Unmount does not issue a duplicate clear.
    view.unmount()
    expect(mocks.clearNativeUnreadBadge).toHaveBeenCalledTimes(1)
  })

  it("does not clear on StrictMode double-mount, signed-in unmount, or initial null viewer", async () => {
    // Initial mount with viewerUserId=null does not wipe active OS notifications.
    const guest = render(<Harness viewerUserId={null} />)
    expect(mocks.clearNativeUnreadBadge).not.toHaveBeenCalled()
    expect(mocks.syncNativeUnreadBadge).not.toHaveBeenCalled()
    guest.unmount()
    expect(mocks.clearNativeUnreadBadge).not.toHaveBeenCalled()

    // StrictMode double-mount and unmount while signed in must not clear the badge.
    mocks.useOptionalAttentionScopes.mockReturnValue([
      makeScope({ scopeId: "dm_1", channelId: "dm_1", ordinaryUnread: true, unreadCount: 2 }),
    ])
    const strictView = render(
      <StrictMode>
        <Harness viewerUserId="user_1" />
      </StrictMode>,
    )
    await waitFor(() => {
      expect(mocks.syncNativeUnreadBadge).toHaveBeenCalledWith({ count: 2, hasUnread: true })
    })
    expect(mocks.clearNativeUnreadBadge).not.toHaveBeenCalled()

    strictView.unmount()
    expect(mocks.clearNativeUnreadBadge).not.toHaveBeenCalled()
  })

  it("does not invoke native badge sync on plain web clients", () => {
    mocks.isDesktop.mockReturnValue(false)
    mocks.isMobile.mockReturnValue(false)

    const view = render(<Harness viewerUserId="user_1" />)
    expect(mocks.useOptionalAttentionScopes).toHaveBeenCalledWith(false)
    expect(mocks.syncNativeUnreadBadge).not.toHaveBeenCalled()

    view.unmount()
    expect(mocks.clearNativeUnreadBadge).not.toHaveBeenCalled()
  })
})
