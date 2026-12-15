import { describe, expect, it } from "vitest";
import {
  isChannelDefaultNotificationLevel,
  isNullableChannelDefaultNotificationLevel,
  resolveEffectiveNotificationLevelWithSource,
} from "./notification-level";

describe("channel default notification level guards", () => {
  it("validates non-null channel default notification levels", () => {
    expect(isChannelDefaultNotificationLevel("all")).toBe(true);
    expect(isChannelDefaultNotificationLevel("mentions")).toBe(true);
    expect(isChannelDefaultNotificationLevel("nothing")).toBe(true);

    expect(isChannelDefaultNotificationLevel(null)).toBe(false);
    expect(isChannelDefaultNotificationLevel(undefined)).toBe(false);
    expect(isChannelDefaultNotificationLevel("")).toBe(false);
    expect(isChannelDefaultNotificationLevel("default")).toBe(false);
    expect(isChannelDefaultNotificationLevel("ALL")).toBe(false);
    expect(isChannelDefaultNotificationLevel(123)).toBe(false);
  });

  it("validates nullable channel default notification levels", () => {
    expect(isNullableChannelDefaultNotificationLevel(null)).toBe(true);
    expect(isNullableChannelDefaultNotificationLevel("all")).toBe(true);
    expect(isNullableChannelDefaultNotificationLevel("mentions")).toBe(true);
    expect(isNullableChannelDefaultNotificationLevel("nothing")).toBe(true);

    expect(isNullableChannelDefaultNotificationLevel(undefined)).toBe(false);
    expect(isNullableChannelDefaultNotificationLevel("default")).toBe(false);
    expect(isNullableChannelDefaultNotificationLevel({})).toBe(false);
  });
});

describe("resolveEffectiveNotificationLevelWithSource (7-tier precedence)", () => {
  it("resolves user_channel > user_parent > user_server > channel_default > parent_default > server_default > 'all'", () => {
    // Tier 1: user_channel wins over everything
    expect(
      resolveEffectiveNotificationLevelWithSource({
        userChannelLevel: "nothing",
        userParentLevel: "all",
        userServerLevel: "mentions",
        channelDefaultLevel: "all",
        parentDefaultLevel: "mentions",
        serverDefaultLevel: "all",
      }),
    ).toEqual({ level: "nothing", source: "user_channel" });

    // Tier 2: user_parent wins when user_channel is unset
    expect(
      resolveEffectiveNotificationLevelWithSource({
        userChannelLevel: null,
        userParentLevel: "all",
        userServerLevel: "nothing",
        channelDefaultLevel: "mentions",
        parentDefaultLevel: "nothing",
        serverDefaultLevel: "mentions",
      }),
    ).toEqual({ level: "all", source: "user_parent" });

    // Tier 3: user_server wins over channel_default / parent_default / server_default
    expect(
      resolveEffectiveNotificationLevelWithSource({
        userServerLevel: "all",
        channelDefaultLevel: "nothing",
        parentDefaultLevel: "mentions",
        serverDefaultLevel: "mentions",
      }),
    ).toEqual({ level: "all", source: "user_server" });

    // Tier 4: channel_default wins over parent_default / server_default
    expect(
      resolveEffectiveNotificationLevelWithSource({
        channelDefaultLevel: "nothing",
        parentDefaultLevel: "mentions",
        serverDefaultLevel: "all",
      }),
    ).toEqual({ level: "nothing", source: "channel_default" });

    // Tier 5: parent_default wins over server_default (threads inheriting parent channel default)
    expect(
      resolveEffectiveNotificationLevelWithSource({
        channelDefaultLevel: null,
        parentDefaultLevel: "mentions",
        serverDefaultLevel: "all",
      }),
    ).toEqual({ level: "mentions", source: "parent_default" });

    // Tier 6: server_default wins over fallback 'all'
    expect(
      resolveEffectiveNotificationLevelWithSource({
        channelDefaultLevel: null,
        parentDefaultLevel: null,
        serverDefaultLevel: "mentions",
      }),
    ).toEqual({ level: "mentions", source: "server_default" });

    // Tier 7: fallback default is 'all'
    expect(resolveEffectiveNotificationLevelWithSource({})).toEqual({
      level: "all",
      source: "default",
    });
  });
});
