import {
  normalizeNotifLevel,
  notifLevelDisplay,
  resolveEffectiveNotificationLevelWithSource,
  type ChannelDefaultNotificationLevel,
  type NotifLevel,
  type NotificationLevelValue,
  type ServerDefaultNotificationLevel,
} from "@alook/shared"

export const CHANNEL_DEFAULT_NOTIFICATION_INHERIT = "__inherit__" as const

const SHORT_LABEL: Record<NotificationLevelValue, string> = { all: "All", mentions: "Mentions", nothing: "Nothing" }
const DISPLAY_LABEL: Record<NotificationLevelValue, string> = { all: "All messages", mentions: "Only @mentions", nothing: "Nothing" }
const SOURCE_PREFIX = {
  channel_default: "Channel default",
  parent_default: "Parent channel default",
  user_parent: "Parent channel setting",
  user_server: "Server setting",
  server_default: "Server default",
  default: "Server default",
  user_channel: "Server default",
} as const

export const serverDefaultNotificationLabel = (level?: ServerDefaultNotificationLevel | null) =>
  DISPLAY_LABEL[level ?? "all"]

export const fromChannelDefaultNotificationSelectValue = (value: string): ChannelDefaultNotificationLevel | null =>
  value === "all" || value === "mentions" || value === "nothing" ? value : null

export function getChannelDefaultNotificationOptions(serverDefault?: ServerDefaultNotificationLevel | null) {
  const s: ServerDefaultNotificationLevel = serverDefault ?? "all"
  return [
    {
      value: CHANNEL_DEFAULT_NOTIFICATION_INHERIT,
      label: `Server default (${SHORT_LABEL[s]})`,
      shortLabel: "Server default",
      desc: `Follows server default (${DISPLAY_LABEL[s]})`,
    },
    { value: "all" as const, label: "All messages", shortLabel: "All", desc: "Notify members and wake bots for every message" },
    { value: "mentions" as const, label: "Only @mentions", shortLabel: "Mentions", desc: "Only notify on @mentions and replies" },
    {
      value: "nothing" as const,
      label: "Nothing",
      shortLabel: "Nothing",
      desc: "Muted by default (members can still turn alerts on)",
    },
  ]
}

const optLevel = (level?: string | null): NotificationLevelValue | null => (level ? normalizeNotifLevel(level) : null)

export function resolveChannelInheritedNotification(input: {
  userParentLevel?: string | null
  userServerLevel?: string | null
  channelDefaultLevel?: ChannelDefaultNotificationLevel | null
  parentDefaultLevel?: ChannelDefaultNotificationLevel | null
  serverDefaultLevel?: ServerDefaultNotificationLevel | null
}) {
  const res = resolveEffectiveNotificationLevelWithSource({
    userChannelLevel: null,
    userParentLevel: optLevel(input.userParentLevel),
    userServerLevel: optLevel(input.userServerLevel),
    channelDefaultLevel: input.channelDefaultLevel ?? null,
    parentDefaultLevel: input.parentDefaultLevel ?? null,
    serverDefaultLevel: input.serverDefaultLevel ?? null,
  })
  return {
    level: notifLevelDisplay(res.level) as NotifLevel,
    value: res.level,
    source: res.source,
    defaultHint: `${SOURCE_PREFIX[res.source]} (${SHORT_LABEL[res.level]})`,
  }
}
