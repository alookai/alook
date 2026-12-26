import { describe, expect, it } from "vitest"
import {
  CHANNEL_DEFAULT_NOTIFICATION_INHERIT,
  fromChannelDefaultNotificationSelectValue,
  getChannelDefaultNotificationOptions,
  resolveChannelInheritedNotification,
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
})
