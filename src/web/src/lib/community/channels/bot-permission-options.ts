import type { ChannelBotDefaultPermission } from "@alook/shared"
import { community_channels_bot_perm_none_desc } from "#paraglide/messages/community_channels_bot_perm_none_desc"
import { community_channels_bot_perm_read_desc } from "#paraglide/messages/community_channels_bot_perm_read_desc"
import { community_channels_bot_perm_write_desc } from "#paraglide/messages/community_channels_bot_perm_write_desc"
import { community_channels_bot_perm_write_label } from "#paraglide/messages/community_channels_bot_perm_write_label"
import { community_members_perm_no_access } from "#paraglide/messages/community_members_perm_no_access"
import { community_members_perm_read_only } from "#paraglide/messages/community_members_perm_read_only"

export const CHANNEL_BOT_PERMISSION_OPTIONS: {
  value: ChannelBotDefaultPermission
  label: string
  desc: string
}[] = [
  {
    value: "write",
    get label() { return community_channels_bot_perm_write_label() },
    get desc() { return community_channels_bot_perm_write_desc() },
  },
  {
    value: "read",
    get label() { return community_members_perm_read_only() },
    get desc() { return community_channels_bot_perm_read_desc() },
  },
  {
    value: "none",
    get label() { return community_members_perm_no_access() },
    get desc() { return community_channels_bot_perm_none_desc() },
  },
]
