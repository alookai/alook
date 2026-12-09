import { describe, expect, it } from "vitest"
import {
  evaluateChannelCapability,
  evaluateServerCapability,
  normalizeChannelPostingPolicy,
  normalizeServerPolicy,
} from "./community-capabilities"

describe("community-capabilities", () => {
  it("normalizes unknown policy values to safe defaults", () => {
    expect(normalizeServerPolicy(undefined)).toEqual({
      invitePolicy: "everyone",
      privateChannelCreatePolicy: "everyone",
      defaultNotificationLevel: "all",
    })
    expect(
      normalizeServerPolicy({
        invitePolicy: "invalid",
        privateChannelCreatePolicy: "admins_only",
        defaultNotificationLevel: "mentions",
      }),
    ).toEqual({
      invitePolicy: "everyone",
      privateChannelCreatePolicy: "admins_only",
      defaultNotificationLevel: "mentions",
    })
    expect(normalizeChannelPostingPolicy("invalid")).toBe("everyone")
    expect(normalizeChannelPostingPolicy("admins_only")).toBe("admins_only")
  })

  it("enforces server capability matrix across roles, bots, and policies", () => {
    const owner = { userId: "u-owner", role: "owner" as const }
    const admin = { userId: "u-admin", role: "admin" as const }
    const member = { userId: "u-member", role: "member" as const }
    const outsider = { userId: "u-out", role: null }
    const bot = { userId: "b-1", role: "member" as const, isBot: true }
    const adminBot = { userId: "b-admin", role: "admin" as const, isBot: true }

    expect(evaluateServerCapability(outsider, "server.create_invite")).toBe(false)
    expect(evaluateServerCapability(bot, "server.create_invite")).toBe(false)
    expect(evaluateServerCapability(member, "server.create_invite", { policy: { invitePolicy: "everyone" } })).toBe(true)
    expect(evaluateServerCapability(member, "server.create_invite", { policy: { invitePolicy: "admins_only" } })).toBe(false)
    expect(evaluateServerCapability(admin, "server.create_invite", { policy: { invitePolicy: "admins_only" } })).toBe(true)

    expect(
      evaluateServerCapability(member, "server.create_private_channel", {
        policy: { privateChannelCreatePolicy: "everyone" },
      }),
    ).toBe(true)
    expect(
      evaluateServerCapability(member, "server.create_private_channel", {
        policy: { privateChannelCreatePolicy: "admins_only" },
      }),
    ).toBe(false)
    expect(
      evaluateServerCapability(admin, "server.create_private_channel", {
        policy: { privateChannelCreatePolicy: "admins_only" },
      }),
    ).toBe(true)
    expect(evaluateServerCapability(adminBot, "server.edit_profile")).toBe(false)
    expect(evaluateServerCapability(adminBot, "server.manage_theme")).toBe(false)
    expect(evaluateServerCapability(admin, "server.manage_theme")).toBe(true)
    expect(evaluateServerCapability(owner, "server.manage_theme")).toBe(true)
    expect(evaluateServerCapability(member, "server.manage_theme")).toBe(false)
    expect(evaluateServerCapability(adminBot, "server.onboard")).toBe(true)

    expect(evaluateServerCapability(member, "server.revoke_invite", { inviteCreatorId: "u-member" })).toBe(true)
    expect(evaluateServerCapability(member, "server.revoke_invite", { inviteCreatorId: "u-other" })).toBe(false)
    expect(evaluateServerCapability(admin, "server.revoke_invite", { inviteCreatorId: "u-other" })).toBe(true)

    expect(
      evaluateServerCapability(admin, "server.manage_member", {
        targetMember: { userId: "u-member", role: "member" },
      }),
    ).toBe(true)
    expect(
      evaluateServerCapability(admin, "server.manage_member", {
        targetMember: { userId: "u-admin-2", role: "admin" },
      }),
    ).toBe(false)
    expect(
      evaluateServerCapability(owner, "server.manage_member", {
        targetMember: { userId: "u-admin-2", role: "admin" },
      }),
    ).toBe(true)

    expect(
      evaluateServerCapability(owner, "server.transfer_ownership", {
        targetMember: { userId: "u-member", role: "member", isBot: false },
      }),
    ).toBe(true)
    expect(
      evaluateServerCapability(owner, "server.transfer_ownership", {
        targetMember: { userId: "b-1", role: "member", isBot: true },
      }),
    ).toBe(false)
    expect(
      evaluateServerCapability(owner, "server.transfer_ownership", {
        targetMember: { userId: "u-owner", role: "owner", isBot: false },
      }),
    ).toBe(false)
    expect(
      evaluateServerCapability(admin, "server.transfer_ownership", {
        targetMember: { userId: "u-member", role: "member", isBot: false },
      }),
    ).toBe(false)
    expect(evaluateServerCapability(owner, "server.delete")).toBe(true)
    expect(evaluateServerCapability(admin, "server.delete")).toBe(false)
  })

  it("enforces zero admin bypass on private channels and read-only posting policy", () => {
    const owner = { userId: "u-owner", role: "owner" as const }
    const admin = { userId: "u-admin", role: "admin" as const }
    const member = { userId: "u-member", role: "member" as const }
    const bot = { userId: "b-1", role: "member" as const, isBot: true }

    const privateOutside = { isPrivate: true, isCreator: false, isChannelMember: false, postingPolicy: "everyone" }
    expect(evaluateChannelCapability(owner, "channel.read", privateOutside)).toBe(false)
    expect(evaluateChannelCapability(admin, "channel.read", privateOutside)).toBe(false)
    expect(evaluateChannelCapability(admin, "channel.manage", privateOutside)).toBe(false)

    const readOnlyPublic = { isPrivate: false, isCreator: false, isChannelMember: false, postingPolicy: "admins_only" }
    expect(evaluateChannelCapability(member, "channel.read", readOnlyPublic)).toBe(true)
    expect(evaluateChannelCapability(member, "channel.react", readOnlyPublic)).toBe(true)
    expect(evaluateChannelCapability(member, "channel.post", readOnlyPublic)).toBe(false)
    expect(evaluateChannelCapability(member, "channel.reply_thread", readOnlyPublic)).toBe(false)
    expect(evaluateChannelCapability(bot, "channel.post", readOnlyPublic)).toBe(false)
    expect(evaluateChannelCapability(admin, "channel.post", readOnlyPublic)).toBe(true)
    expect(evaluateChannelCapability(owner, "channel.reply_thread", readOnlyPublic)).toBe(true)

    const privateCreator = { isPrivate: true, isCreator: true, isChannelMember: true, postingPolicy: "everyone" }
    expect(evaluateChannelCapability(member, "channel.manage", privateCreator)).toBe(true)
    expect(evaluateChannelCapability(member, "channel.manage_posting_policy", privateCreator)).toBe(false)
    expect(evaluateChannelCapability(admin, "channel.manage_posting_policy", privateCreator)).toBe(true)
    expect(
      evaluateChannelCapability(member, "channel.remove_member", {
        ...privateCreator,
        targetUserId: "u-other",
        targetIsCreator: false,
      }),
    ).toBe(true)
    expect(
      evaluateChannelCapability(admin, "channel.remove_member", {
        isPrivate: true,
        isCreator: false,
        isChannelMember: true,
        targetUserId: "u-other",
        targetIsCreator: false,
      }),
    ).toBe(false)
  })
})
