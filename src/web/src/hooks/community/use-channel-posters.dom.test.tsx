import { afterEach, describe, expect, it, vi } from "vitest"
import { renderCommunityHook } from "@/test/community-owner-harness"
import { useReadOnlyChannelPosters } from "./use-channel-posters"

describe("useReadOnlyChannelPosters botDefaultPermission gating", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("exposes onSetBotDefaultPermission and pending state only for top-level server channel admins", async () => {
    const onSetBotDefaultPermission = vi.fn()

    // Top-level channel + admin: handler and pending state are exposed.
    const topLevelAdmin = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_1",
        postingPolicy: "everyone",
        botDefaultPermission: "write",
        isChildChannel: false,
        isPrivate: false,
        viewerUserId: "u_admin",
        viewerRole: "admin",
        enabled: false,
        onSetBotDefaultPermission,
        botDefaultPermissionPending: true,
      }),
    )
    expect(topLevelAdmin.result.current.readOnlyPosters?.onSetBotDefaultPermission).toBe(onSetBotDefaultPermission)
    expect(topLevelAdmin.result.current.readOnlyPosters?.botDefaultPermissionPending).toBe(true)
    topLevelAdmin.unmount()

    // Thread / forum post child channel + admin: stripped even when handler is passed.
    const threadAdmin = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_1",
        postingPolicy: "everyone",
        botDefaultPermission: "write",
        isChildChannel: true,
        isPrivate: false,
        viewerUserId: "u_admin",
        viewerRole: "admin",
        enabled: false,
        onSetBotDefaultPermission,
        botDefaultPermissionPending: true,
      }),
    )
    expect(threadAdmin.result.current.readOnlyPosters?.canManage).toBe(true)
    expect(threadAdmin.result.current.readOnlyPosters?.onSetBotDefaultPermission).toBeUndefined()
    expect(threadAdmin.result.current.readOnlyPosters?.botDefaultPermissionPending).toBeUndefined()
    threadAdmin.unmount()

    // Top-level channel + non-admin member: stripped even when permission layer is active.
    const topLevelMember = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_1",
        postingPolicy: "everyone",
        botDefaultPermission: "none",
        isChildChannel: false,
        isPrivate: false,
        viewerUserId: "u_member",
        viewerRole: "member",
        enabled: false,
        onSetBotDefaultPermission,
        botDefaultPermissionPending: false,
      }),
    )
    expect(topLevelMember.result.current.readOnlyPosters?.canManage).toBe(false)
    expect(topLevelMember.result.current.readOnlyPosters?.onSetBotDefaultPermission).toBeUndefined()
    expect(topLevelMember.result.current.readOnlyPosters?.botDefaultPermissionPending).toBeUndefined()
    topLevelMember.unmount()
  })
})
