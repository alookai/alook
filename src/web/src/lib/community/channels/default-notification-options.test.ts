import { common_filter_all } from "#paraglide/messages/common_filter_all"
import {
  community_channels_default_notif_inherit_label,
} from "#paraglide/messages/community_channels_default_notif_inherit_label"
import {
  community_channels_default_notif_short_mentions,
} from "#paraglide/messages/community_channels_default_notif_short_mentions"
import {
  community_channels_default_notif_source_channel,
} from "#paraglide/messages/community_channels_default_notif_source_channel"
import {
  community_channels_default_notif_source_hint,
} from "#paraglide/messages/community_channels_default_notif_source_hint"
import {
  community_settings_trust_notif_mentions,
} from "#paraglide/messages/community_settings_trust_notif_mentions"
import { setLocale } from "#paraglide/runtime"
import { afterEach, describe, expect, it } from "vitest"
import {
  CHANNEL_DEFAULT_NOTIFICATION_INHERIT,
  fromChannelDefaultNotificationSelectValue,
  getChannelDefaultNotificationOptions,
  resolveChannelInheritedNotification,
  serverDefaultNotificationLabel,
} from "./default-notification-options"

describe("channel default notification options & SSOT inheritance", () => {
  it("parses select values and formats options with server default context", () => {
    expect(fromChannelDefaultNotificationSelectValue(CHANNEL_DEFAULT_NOTIFICATION_INHERIT)).toBeNull()
    expect(fromChannelDefaultNotificationSelectValue("mentions")).toBe("mentions")
    expect(fromChannelDefaultNotificationSelectValue("nothing")).toBe("nothing")
    expect(getChannelDefaultNotificationOptions("mentions").map((o) => [o.value, o.label, o.shortLabel])).toEqual([
      [CHANNEL_DEFAULT_NOTIFICATION_INHERIT, "Server default (Mentions)", "Server default"],
      ["all", "All messages", "All"],
      ["mentions", "Only @mentions", "Mentions"],
      ["nothing", "Nothing", "Nothing"],
    ])
  })

  it("resolves effective level and source subtitle through shared 7-level SSOT", () => {
    expect(resolveChannelInheritedNotification({ channelDefaultLevel: "all", serverDefaultLevel: "mentions" }))
      .toMatchObject({ level: "All Messages", source: "channel_default", defaultHint: "Channel default (All)" })
    expect(resolveChannelInheritedNotification({ parentDefaultLevel: "all", serverDefaultLevel: "mentions" }))
      .toMatchObject({ level: "All Messages", source: "parent_default", defaultHint: "Parent channel default (All)" })
    expect(resolveChannelInheritedNotification({ userParentLevel: "Only @mentions", userServerLevel: "Nothing", parentDefaultLevel: "all" }))
      .toMatchObject({
        level: "Only @mentions",
        source: "user_parent",
        defaultHint: "Parent channel setting (Mentions)",
      })
    expect(resolveChannelInheritedNotification({ userServerLevel: "Nothing", channelDefaultLevel: "all", serverDefaultLevel: "mentions" }))
      .toMatchObject({ level: "Nothing", source: "user_server", defaultHint: "Server setting (Nothing)" })
    expect(resolveChannelInheritedNotification({ channelDefaultLevel: null, serverDefaultLevel: "mentions" }))
      .toMatchObject({ level: "Only @mentions", source: "server_default", defaultHint: "Server default (Mentions)" })
    expect(resolveChannelInheritedNotification({}))
      .toMatchObject({ level: "All Messages", source: "default", defaultHint: "Server default (All)" })
  })

  it("localizes option labels, server default label, and inherited hints reactively", () => {
    setLocale("zh-CN")
    expect(serverDefaultNotificationLabel("mentions")).toBe(community_settings_trust_notif_mentions())
    expect(getChannelDefaultNotificationOptions("mentions")[0]!.label).toBe(
      community_channels_default_notif_inherit_label({
        level: community_channels_default_notif_short_mentions(),
      }),
    )
    expect(resolveChannelInheritedNotification({ channelDefaultLevel: "all", serverDefaultLevel: "mentions" }))
      .toMatchObject({
        defaultHint: community_channels_default_notif_source_hint({
          source: community_channels_default_notif_source_channel(),
          level: common_filter_all(),
        }),
      })
  })

  afterEach(() => {
    setLocale("en")
  })
})
