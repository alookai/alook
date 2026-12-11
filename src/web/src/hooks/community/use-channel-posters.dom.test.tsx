import { afterEach, describe, expect, it, vi } from "vitest"
import { renderCommunityHook } from "@/test/community-owner-harness"
import { useReadOnlyChannelPosters } from "./use-channel-posters"

describe("useReadOnlyChannelPosters permission management gating", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("exposes permission management handlers only for top-level server channel admins and keeps child threads read-only", async () => {
    const onSetBotDefaultPermission = vi.fn()

    // Top-level channel + admin: full permission management is exposed.
    const topLevelAdmin = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_1",
        postingPolicy: "admins_only",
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
    expect(topLevelAdmin.result.current.canManagePosters).toBe(true)
    expect(topLevelAdmin.result.current.readOnlyPosters?.canManage).toBe(true)
    expect(topLevelAdmin.result.current.readOnlyPosters?.onTogglePoster).toBeTypeOf("function")
    expect(topLevelAdmin.result.current.readOnlyPosters?.onSetPermission).toBeTypeOf("function")
    expect(topLevelAdmin.result.current.readOnlyPosters?.onResetPermission).toBeTypeOf("function")
    expect(topLevelAdmin.result.current.readOnlyPosters?.onSetBotDefaultPermission).toBe(onSetBotDefaultPermission)
    expect(topLevelAdmin.result.current.readOnlyPosters?.botDefaultPermissionPending).toBe(true)
    topLevelAdmin.unmount()

    // Default thread / forum post + admin: no permission management chrome at all.
    const defaultThreadAdmin = await renderCommunityHook(() =>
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
    expect(defaultThreadAdmin.result.current.canManagePosters).toBe(false)
    expect(defaultThreadAdmin.result.current.readOnlyPosters).toBeUndefined()
    defaultThreadAdmin.unmount()

    // Restricted thread / forum post + admin: inherited permission state stays visible read-only,
    // while every mutation handler is stripped so post-level actions cannot mutate the parent channel.
    const restrictedThreadAdmin = await renderCommunityHook(() =>
      useReadOnlyChannelPosters({
        anchorChannelId: "ch_1",
        postingPolicy: "admins_only",
        botDefaultPermission: "none",
        isChildChannel: true,
        isPrivate: false,
        viewerUserId: "u_admin",
        viewerRole: "admin",
        enabled: false,
        onSetBotDefaultPermission,
        botDefaultPermissionPending: true,
      }),
    )
    expect(restrictedThreadAdmin.result.current.canManagePosters).toBe(false)
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.isReadOnlyChannel).toBe(true)
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.botDefaultPermission).toBe("none")
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.canManage).toBe(false)
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.onTogglePoster).toBeUndefined()
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.onSetPermission).toBeUndefined()
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.onResetPermission).toBeUndefined()
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.onSetBotDefaultPermission).toBeUndefined()
    expect(restrictedThreadAdmin.result.current.readOnlyPosters?.botDefaultPermissionPending).toBeUndefined()
    restrictedThreadAdmin.unmount()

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
    expect(topLevelMember.result.current.canManagePosters).toBe(false)
    expect(topLevelMember.result.current.readOnlyPosters?.canManage).toBe(false)
    expect(topLevelMember.result.current.readOnlyPosters?.onTogglePoster).toBeUndefined()
    expect(topLevelMember.result.current.readOnlyPosters?.onSetPermission).toBeUndefined()
    expect(topLevelMember.result.current.readOnlyPosters?.onResetPermission).toBeUndefined()
    expect(topLevelMember.result.current.readOnlyPosters?.onSetBotDefaultPermission).toBeUndefined()
    expect(topLevelMember.result.current.readOnlyPosters?.botDefaultPermissionPending).toBeUndefined()
    topLevelMember.unmount()
  })
})
