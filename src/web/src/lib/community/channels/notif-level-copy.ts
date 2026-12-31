import { assertNever, type NotificationLevelValue } from "@alook/shared"
import * as m from "#paraglide/messages"

export type NotifLevelCopy = Readonly<{
  label: string
  hint: string
}>

export function getNotifLevelCopy(value: NotificationLevelValue): NotifLevelCopy {
  switch (value) {
    case "all":
      return {
        label: m.community_channels_notif_level_all_label(),
        hint: m.community_channels_notif_level_all_hint(),
      }
    case "mentions":
      return {
        label: m.community_channels_notif_level_mentions_label(),
        hint: m.community_channels_notif_level_mentions_hint(),
      }
    case "nothing":
      return {
        label: m.community_channels_notif_level_muted_label(),
        hint: m.community_channels_notif_level_muted_hint(),
      }
    default:
      return assertNever(value)
  }
}
