import {
  normalizeNotifLevel,
  notifLevelDisplay,
  resolveEffectiveNotificationLevelWithSource,
  type ChannelDefaultNotificationLevel,
  type NotifLevel,
  type NotificationLevelValue,
  type ServerDefaultNotificationLevel,
} from "@alook/shared"
import { common_filter_all } from "#paraglide/messages/common_filter_all"
import {
  community_channels_default_notif_all_desc,
} from "#paraglide/messages/community_channels_default_notif_all_desc"
import {
  community_channels_default_notif_inherit_desc,
} from "#paraglide/messages/community_channels_default_notif_inherit_desc"
import {
  community_channels_default_notif_inherit_label,
} from "#paraglide/messages/community_channels_default_notif_inherit_label"
import {
  community_channels_default_notif_mentions_desc,
} from "#paraglide/messages/community_channels_default_notif_mentions_desc"
import {
  community_channels_default_notif_nothing_desc,
} from "#paraglide/messages/community_channels_default_notif_nothing_desc"
import {
  community_channels_default_notif_short_mentions,
} from "#paraglide/messages/community_channels_default_notif_short_mentions"
import {
  community_channels_default_notif_short_nothing,
} from "#paraglide/messages/community_channels_default_notif_short_nothing"
import {
  community_channels_default_notif_source_channel,
} from "#paraglide/messages/community_channels_default_notif_source_channel"
import {
  community_channels_default_notif_source_hint,
} from "#paraglide/messages/community_channels_default_notif_source_hint"
import {
  community_channels_default_notif_source_parent_default,
} from "#paraglide/messages/community_channels_default_notif_source_parent_default"
import {
  community_channels_default_notif_source_parent_setting,
} from "#paraglide/messages/community_channels_default_notif_source_parent_setting"
import {
  community_channels_default_notif_source_server_setting,
} from "#paraglide/messages/community_channels_default_notif_source_server_setting"
import {
  community_settings_channels_server_default,
} from "#paraglide/messages/community_settings_channels_server_default"
import { community_settings_trust_notif_all } from "#paraglide/messages/community_settings_trust_notif_all"
import { community_settings_trust_notif_mentions } from "#paraglide/messages/community_settings_trust_notif_mentions"

export const CHANNEL_DEFAULT_NOTIFICATION_INHERIT = "__inherit__" as const

const SHORT_LABEL_GETTERS: Readonly<Record<NotificationLevelValue, () => string>> = {
  all: common_filter_all,
  mentions: community_channels_default_notif_short_mentions,
  nothing: community_channels_default_notif_short_nothing,
}

const DISPLAY_LABEL_GETTERS: Readonly<Record<NotificationLevelValue, () => string>> = {
  all: community_settings_trust_notif_all,
  mentions: community_settings_trust_notif_mentions,
  nothing: community_channels_default_notif_short_nothing,
}

const SOURCE_PREFIX_GETTERS = {
  channel_default: community_channels_default_notif_source_channel,
  parent_default: community_channels_default_notif_source_parent_default,
  user_parent: community_channels_default_notif_source_parent_setting,
  user_server: community_channels_default_notif_source_server_setting,
  server_default: community_settings_channels_server_default,
  default: community_settings_channels_server_default,
  user_channel: community_settings_channels_server_default,
} as const

export const serverDefaultNotificationLabel = (level?: ServerDefaultNotificationLevel | null) =>
  DISPLAY_LABEL_GETTERS[level ?? "all"]()

export const fromChannelDefaultNotificationSelectValue = (value: string): ChannelDefaultNotificationLevel | null =>
  value === "all" || value === "mentions" || value === "nothing" ? value : null

export function getChannelDefaultNotificationOptions(serverDefault?: ServerDefaultNotificationLevel | null) {
  const s: ServerDefaultNotificationLevel = serverDefault ?? "all"
  return [
    {
      value: CHANNEL_DEFAULT_NOTIFICATION_INHERIT,
      label: community_channels_default_notif_inherit_label({ level: SHORT_LABEL_GETTERS[s]() }),
      shortLabel: community_settings_channels_server_default(),
      desc: community_channels_default_notif_inherit_desc({ level: DISPLAY_LABEL_GETTERS[s]() }),
    },
    {
      value: "all" as const,
      label: community_settings_trust_notif_all(),
      shortLabel: common_filter_all(),
      desc: community_channels_default_notif_all_desc(),
    },
    {
      value: "mentions" as const,
      label: community_settings_trust_notif_mentions(),
      shortLabel: community_channels_default_notif_short_mentions(),
      desc: community_channels_default_notif_mentions_desc(),
    },
    {
      value: "nothing" as const,
      label: community_channels_default_notif_short_nothing(),
      shortLabel: community_channels_default_notif_short_nothing(),
      desc: community_channels_default_notif_nothing_desc(),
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
    defaultHint: community_channels_default_notif_source_hint({
      source: SOURCE_PREFIX_GETTERS[res.source](),
      level: SHORT_LABEL_GETTERS[res.level](),
    }),
  }
}
