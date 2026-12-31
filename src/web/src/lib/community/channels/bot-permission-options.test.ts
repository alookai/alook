import { community_channels_bot_perm_none_desc } from "#paraglide/messages/community_channels_bot_perm_none_desc"
import { community_channels_bot_perm_read_desc } from "#paraglide/messages/community_channels_bot_perm_read_desc"
import { community_channels_bot_perm_write_desc } from "#paraglide/messages/community_channels_bot_perm_write_desc"
import { community_channels_bot_perm_write_label } from "#paraglide/messages/community_channels_bot_perm_write_label"
import { community_members_perm_no_access } from "#paraglide/messages/community_members_perm_no_access"
import { community_members_perm_read_only } from "#paraglide/messages/community_members_perm_read_only"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import { CHANNEL_BOT_PERMISSION_OPTIONS } from "./bot-permission-options"

describe("CHANNEL_BOT_PERMISSION_OPTIONS", () => {
  afterEach(() => {
    setLocale("en")
  })

  it("exposes English labels by default and updates dynamically when locale changes", () => {
    expect(CHANNEL_BOT_PERMISSION_OPTIONS.map((o) => [o.value, o.label, o.desc])).toEqual([
      ["write", "Can read & write", "Server bots can read and post here"],
      ["read", "Read-only", "Server bots can read and react here"],
      ["none", "No access", "Hidden from bots unless granted access"],
    ])

    setLocale("zh-CN")
    expect(CHANNEL_BOT_PERMISSION_OPTIONS.map((o) => [o.value, o.label, o.desc])).toEqual([
      ["write", community_channels_bot_perm_write_label(), community_channels_bot_perm_write_desc()],
      ["read", community_members_perm_read_only(), community_channels_bot_perm_read_desc()],
      ["none", community_members_perm_no_access(), community_channels_bot_perm_none_desc()],
    ])
    expect(CHANNEL_BOT_PERMISSION_OPTIONS[0]!.label).not.toBe("Can read & write")
  })
})
