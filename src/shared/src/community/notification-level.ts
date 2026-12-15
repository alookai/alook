import {
  NOTIFICATION_LEVEL_VALUES,
  type NotificationLevelValue,
} from "../constants/community";

export type ChannelDefaultNotificationLevel = NotificationLevelValue;

export type NotificationLevelSource =
  | "user_channel"
  | "user_parent"
  | "user_server"
  | "channel_default"
  | "parent_default"
  | "server_default"
  | "default";

export type EffectiveNotificationLevelInput = {
  userChannelLevel?: NotificationLevelValue | null;
  userParentLevel?: NotificationLevelValue | null;
  userServerLevel?: NotificationLevelValue | null;
  channelDefaultLevel?: ChannelDefaultNotificationLevel | null;
  parentDefaultLevel?: ChannelDefaultNotificationLevel | null;
  serverDefaultLevel?: NotificationLevelValue | null;
};

export type EffectiveNotificationLevelResolution = {
  level: NotificationLevelValue;
  source: NotificationLevelSource;
};

export function isChannelDefaultNotificationLevel(
  value: unknown,
): value is ChannelDefaultNotificationLevel {
  return (
    typeof value === "string"
    && (NOTIFICATION_LEVEL_VALUES as readonly string[]).includes(value)
  );
}

export function isNullableChannelDefaultNotificationLevel(
  value: unknown,
): value is ChannelDefaultNotificationLevel | null {
  return value === null || isChannelDefaultNotificationLevel(value);
}

/**
 * Single source of truth for effective notification level resolution.
 *
 * Precedence:
 *   user_channel > user_parent > user_server > channel_default > parent_default > server_default > 'all'
 *
 * Shared by client UI (`@alook/web`) and backend eligibility queries (`@alook/shared/db`).
 */
export function resolveEffectiveNotificationLevelWithSource(
  input: EffectiveNotificationLevelInput,
): EffectiveNotificationLevelResolution {
  if (input.userChannelLevel) {
    return { level: input.userChannelLevel, source: "user_channel" };
  }
  if (input.userParentLevel) {
    return { level: input.userParentLevel, source: "user_parent" };
  }
  if (input.userServerLevel) {
    return { level: input.userServerLevel, source: "user_server" };
  }
  if (input.channelDefaultLevel) {
    return { level: input.channelDefaultLevel, source: "channel_default" };
  }
  if (input.parentDefaultLevel) {
    return { level: input.parentDefaultLevel, source: "parent_default" };
  }
  if (input.serverDefaultLevel) {
    return { level: input.serverDefaultLevel, source: "server_default" };
  }
  return { level: "all", source: "default" };
}
