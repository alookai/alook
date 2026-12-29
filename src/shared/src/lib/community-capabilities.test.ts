import { describe, expect, it } from "vitest"
import {
  MAX_SERVER_THEME_JSON_BYTES,
  buildMessageSurfaceAccessContext,
  canBotInheritServerCreate,
  evaluateChannelCapability,
  evaluateServerCapability,
  isValidServerTheme,
  normalizeChannelBotDefaultPermission,
  normalizeChannelPostingPolicy,
  normalizeServerPolicy,
  overrideRelationToPermission,
  permissionToOverrideRelation,
  resolveChannelPermission,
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
    expect(evaluateServerCapability(adminBot, "server.onboard")).toBe(false)
    expect(evaluateServerCapability(admin, "server.onboard")).toBe(true)
    expect(evaluateServerCapability(member, "server.onboard")).toBe(false)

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

  it("enforces owner/admin bot server-creation inheritance rules", () => {
    expect(
      canBotInheritServerCreate({
        botMemberRole: "member",
        botAccessMode: "read_write",
        ownerRole: "owner",
      }),
    ).toEqual({ ok: true })
    expect(
      canBotInheritServerCreate({
        botMemberRole: "member",
        botAccessMode: null,
        ownerRole: "admin",
      }),
    ).toEqual({ ok: true })
    expect(
      canBotInheritServerCreate({
        botMemberRole: null,
        botAccessMode: "read_write",
        ownerRole: "owner",
      }),
    ).toEqual({ ok: false, reason: "not_member" })
    expect(
      canBotInheritServerCreate({
        botMemberRole: "member",
        botAccessMode: "read_only",
        ownerRole: "owner",
      }),
    ).toEqual({ ok: false, reason: "server_read_only" })
    expect(
      canBotInheritServerCreate({
        botMemberRole: "member",
        botAccessMode: "read_write",
        ownerRole: "member",
      }),
    ).toEqual({ ok: false, reason: "owner_not_admin" })
    expect(
      canBotInheritServerCreate({
        botMemberRole: "member",
        botAccessMode: "read_write",
        ownerRole: null,
      }),
    ).toEqual({ ok: false, reason: "owner_not_admin" })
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

  it("resolves unified 3-tier channel permissions across roles, bots, policies, and overrides", () => {
    expect(normalizeChannelBotDefaultPermission("invalid")).toBe("write")
    expect(normalizeChannelBotDefaultPermission("read")).toBe("read")
    expect(normalizeChannelBotDefaultPermission("none")).toBe("none")
    expect(permissionToOverrideRelation("write")).toBe("poster")
    expect(permissionToOverrideRelation("read")).toBe("perm_read")
    expect(permissionToOverrideRelation("none")).toBe("perm_none")
    expect(overrideRelationToPermission("poster")).toBe("write")
    expect(overrideRelationToPermission("perm_read")).toBe("read")
    expect(overrideRelationToPermission("perm_none")).toBe("none")
    expect(overrideRelationToPermission("access")).toBeNull()

    const owner = { userId: "u-owner", role: "owner" as const, isBot: false }
    const admin = { userId: "u-admin", role: "admin" as const, isBot: false }
    const member = { userId: "u-member", role: "member" as const, isBot: false }
    const bot = { userId: "b-1", role: "member" as const, isBot: true }
    const adminRoleBot = { userId: "b-admin", role: "admin" as const, isBot: true }

    // Human owners/admins always resolve to write regardless of policy or override.
    expect(resolveChannelPermission({ postingPolicy: "admins_only", botDefaultPermission: "none" }, owner, "perm_none")).toBe("write")
    expect(resolveChannelPermission({ postingPolicy: "admins_only", botDefaultPermission: "none" }, admin, "perm_read")).toBe("write")

    // Bot defaults + admins_only cap.
    expect(resolveChannelPermission({ postingPolicy: "everyone", botDefaultPermission: "write" }, bot)).toBe("write")
    expect(resolveChannelPermission({ postingPolicy: "admins_only", botDefaultPermission: "write" }, bot)).toBe("read")
    expect(resolveChannelPermission({ postingPolicy: "admins_only", botDefaultPermission: "write" }, adminRoleBot)).toBe("read")
    expect(resolveChannelPermission({ postingPolicy: "everyone", botDefaultPermission: "read" }, bot)).toBe("read")
    expect(resolveChannelPermission({ postingPolicy: "everyone", botDefaultPermission: "none" }, bot)).toBe("none")
    expect(resolveChannelPermission({ postingPolicy: "admins_only", botDefaultPermission: "none" }, bot)).toBe("none")

    // Explicit overrides take precedence over channel defaults for both humans and bots.
    expect(resolveChannelPermission({ postingPolicy: "admins_only", botDefaultPermission: "none" }, bot, "poster")).toBe("write")
    expect(resolveChannelPermission({ postingPolicy: "everyone", botDefaultPermission: "none" }, bot, "perm_read")).toBe("read")
    expect(resolveChannelPermission({ postingPolicy: "everyone", botDefaultPermission: "write" }, bot, "perm_none")).toBe("none")
    expect(resolveChannelPermission({ postingPolicy: "everyone", botDefaultPermission: "write" }, member, "perm_read")).toBe("read")
    expect(resolveChannelPermission({ postingPolicy: "everyone", botDefaultPermission: "write" }, member, "perm_none")).toBe("none")
    expect(resolveChannelPermission({ postingPolicy: "admins_only", botDefaultPermission: "write" }, member, "poster")).toBe("write")

    // Capability enforcement: read allows react while blocking post; none blocks read/react/post.
    const botReadCtx = { isPrivate: false, isCreator: false, isChannelMember: false, postingPolicy: "everyone", botDefaultPermission: "read" }
    expect(evaluateChannelCapability(bot, "channel.read", botReadCtx)).toBe(true)
    expect(evaluateChannelCapability(bot, "channel.react", botReadCtx)).toBe(true)
    expect(evaluateChannelCapability(bot, "channel.post", botReadCtx)).toBe(false)
    expect(evaluateChannelCapability(bot, "channel.reply_thread", botReadCtx)).toBe(false)

    const botNoneCtx = { isPrivate: false, isCreator: false, isChannelMember: false, postingPolicy: "everyone", botDefaultPermission: "none" }
    expect(evaluateChannelCapability(bot, "channel.read", botNoneCtx)).toBe(false)
    expect(evaluateChannelCapability(bot, "channel.react", botNoneCtx)).toBe(false)
    expect(evaluateChannelCapability(bot, "channel.post", botNoneCtx)).toBe(false)

    expect(evaluateChannelCapability(bot, "channel.post", { ...botNoneCtx, permissionOverride: "poster" })).toBe(true)
    expect(evaluateChannelCapability(bot, "channel.react", { ...botNoneCtx, permissionOverride: "poster" })).toBe(true)
    expect(evaluateChannelCapability(member, "channel.read", { ...botReadCtx, permissionOverride: "perm_none" })).toBe(false)
    expect(evaluateChannelCapability(member, "channel.react", { ...botReadCtx, permissionOverride: "perm_none" })).toBe(false)
    expect(evaluateChannelCapability(member, "channel.react", { ...botReadCtx, permissionOverride: "perm_read" })).toBe(true)
    expect(evaluateChannelCapability(member, "channel.post", { ...botReadCtx, permissionOverride: "perm_read" })).toBe(false)

    // Decoupled isBot + applyBotDefault: hidden bot with admin role still cannot bypass overrides or admins_only.
    const hiddenAdminBot = { userId: "b-hidden-admin", role: "admin" as const, isBot: true, applyBotDefault: false }
    expect(resolveChannelPermission({ postingPolicy: "admins_only", botDefaultPermission: "none" }, hiddenAdminBot)).toBe("read")
    expect(resolveChannelPermission({ postingPolicy: "everyone", botDefaultPermission: "none" }, hiddenAdminBot, "perm_none")).toBe("none")
    expect(resolveChannelPermission({ postingPolicy: "everyone", botDefaultPermission: "none" }, hiddenAdminBot, "perm_read")).toBe("read")
    expect(resolveChannelPermission({ postingPolicy: "everyone", botDefaultPermission: "none" }, hiddenAdminBot)).toBe("write")

    // buildMessageSurfaceAccessContext fails closed when ownerMember is missing (botOwnerHideMyBots = null/undefined).
    const baseRow = {
      channel: { serverId: "srv_1", creatorId: "u-owner" },
      serverMemberId: "sm_bot",
      serverMemberRole: "admin",
      anchorCategoryPrivate: 0,
      selfAccessId: null,
      permissionOverride: null,
      selfIsBot: 1,
      selfOwnerUserId: "u-owner",
      botOwnerAllowInPrivate: null,
      botOwnerAccessId: null,
    }
    expect(buildMessageSurfaceAccessContext({ ...baseRow, botOwnerHideMyBots: null })).toMatchObject({
      isBot: true,
      applyBotDefault: true,
      isHiddenBot: false,
    })
    expect(buildMessageSurfaceAccessContext({ ...baseRow, botOwnerHideMyBots: 0 })).toMatchObject({
      isBot: true,
      applyBotDefault: true,
      isHiddenBot: false,
    })
    expect(buildMessageSurfaceAccessContext({ ...baseRow, botOwnerHideMyBots: 1 })).toMatchObject({
      isBot: true,
      applyBotDefault: false,
      isHiddenBot: true,
    })
  })

  it("validates null, bare theme identifiers, and bounded structured JSON server themes", () => {
    expect(isValidServerTheme(null)).toBe(true)
    expect(isValidServerTheme("technostalgia")).toBe(true)
    expect(isValidServerTheme("clean-warm")).toBe(true)
    expect(isValidServerTheme("my_theme_1")).toBe(true)
    expect(isValidServerTheme("a".repeat(64))).toBe(true)

    const validConfig = JSON.stringify({
      v: 1,
      pack: "technostalgia",
      mode: "dark",
      preset: "cobalt",
      surface: { radiusScale: "round", fontPreset: "serif", texture: "paper" },
      customPalette: { accent: "#3d67a8", surfaceTint: "#faf6ee", tintStrength: 40 },
    })
    expect(isValidServerTheme(validConfig)).toBe(true)

    // Whitespace, casing, and length rejections
    expect(isValidServerTheme("")).toBe(false)
    expect(isValidServerTheme("  technostalgia  ")).toBe(false)
    expect(isValidServerTheme("Technostalgia")).toBe(false)
    expect(isValidServerTheme("a".repeat(65))).toBe(false)
    expect(isValidServerTheme("-bad")).toBe(false)

    // Structured JSON validation rejections
    const oversized = JSON.stringify({
      v: 1,
      pack: "technostalgia",
      mode: "light",
    }) + " ".repeat(MAX_SERVER_THEME_JSON_BYTES)
    expect(isValidServerTheme(oversized)).toBe(false)
    expect(isValidServerTheme("{not-valid-json")).toBe(false)
    expect(isValidServerTheme(JSON.stringify({ v: 1, pack: "technostalgia", extra: true }))).toBe(false)
    expect(
      isValidServerTheme(
        JSON.stringify({ v: 1, pack: "technostalgia", customPalette: { accent: "not-hex" } }),
      ),
    ).toBe(false)
    expect(
      isValidServerTheme('{"v":1,"pack":"technostalgia","__proto__":{"admin":true}}'),
    ).toBe(false)

    // Non-string rejections
    expect(isValidServerTheme(undefined)).toBe(false)
    expect(isValidServerTheme(123)).toBe(false)
    expect(isValidServerTheme({ v: 1, pack: "technostalgia" })).toBe(false)
    expect(isValidServerTheme(["technostalgia"])).toBe(false)
  })
})
