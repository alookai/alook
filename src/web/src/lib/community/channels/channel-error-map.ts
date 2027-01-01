import type { ApiErrorParams } from "@alook/sdk/errors"
import {
  MAX_CHANNEL_NAME_LENGTH,
  MAX_CHANNEL_TOPIC_LENGTH,
  MAX_FORUM_TAG_LENGTH,
  MAX_GROUP_DM_MEMBERS,
} from "@alook/shared"
import {
  community_channels_err_admin_already_has_write,
} from "#paraglide/messages/community_channels_err_admin_already_has_write"
import {
  community_channels_err_already_pinned,
} from "#paraglide/messages/community_channels_err_already_pinned"
import {
  community_channels_err_archived,
} from "#paraglide/messages/community_channels_err_archived"
import {
  community_channels_err_bot_private_restricted,
} from "#paraglide/messages/community_channels_err_bot_private_restricted"
import {
  community_channels_err_cannot_remove_creator,
} from "#paraglide/messages/community_channels_err_cannot_remove_creator"
import {
  community_channels_err_cannot_remove_group_owner,
} from "#paraglide/messages/community_channels_err_cannot_remove_group_owner"
import {
  community_channels_err_dm_cannot_leave,
} from "#paraglide/messages/community_channels_err_dm_cannot_leave"
import {
  community_channels_err_forum_delete_opener,
} from "#paraglide/messages/community_channels_err_forum_delete_opener"
import {
  community_channels_err_forum_post_cannot_rename,
} from "#paraglide/messages/community_channels_err_forum_post_cannot_rename"
import {
  community_channels_err_forum_tag_too_long,
} from "#paraglide/messages/community_channels_err_forum_tag_too_long"
import {
  community_channels_err_last_member,
} from "#paraglide/messages/community_channels_err_last_member"
import {
  community_channels_err_message_not_found,
} from "#paraglide/messages/community_channels_err_message_not_found"
import {
  community_channels_err_name_exists,
} from "#paraglide/messages/community_channels_err_name_exists"
import {
  community_channels_err_name_length,
} from "#paraglide/messages/community_channels_err_name_length"
import {
  community_channels_err_name_required,
} from "#paraglide/messages/community_channels_err_name_required"
import {
  community_channels_err_not_found,
} from "#paraglide/messages/community_channels_err_not_found"
import {
  community_channels_err_not_private,
} from "#paraglide/messages/community_channels_err_not_private"
import {
  community_channels_err_participant_not_found,
} from "#paraglide/messages/community_channels_err_participant_not_found"
import {
  community_channels_err_perm_override_not_found,
} from "#paraglide/messages/community_channels_err_perm_override_not_found"
import {
  community_channels_err_poster_grant_not_found,
} from "#paraglide/messages/community_channels_err_poster_grant_not_found"
import {
  community_channels_err_privacy_boundary,
} from "#paraglide/messages/community_channels_err_privacy_boundary"
import {
  community_channels_err_public_cannot_leave,
} from "#paraglide/messages/community_channels_err_public_cannot_leave"
import {
  community_channels_err_read_only,
} from "#paraglide/messages/community_channels_err_read_only"
import {
  community_channels_err_thread_not_found,
} from "#paraglide/messages/community_channels_err_thread_not_found"
import {
  community_channels_err_topic_too_long,
} from "#paraglide/messages/community_channels_err_topic_too_long"
import {
  community_channels_err_user_no_private_access,
} from "#paraglide/messages/community_channels_err_user_no_private_access"
import {
  community_channels_err_user_not_in_parent,
} from "#paraglide/messages/community_channels_err_user_not_in_parent"
import {
  community_channels_group_leave_last_member,
} from "#paraglide/messages/community_channels_group_leave_last_member"
import {
  community_channels_group_member_limit,
} from "#paraglide/messages/community_channels_group_member_limit"
import {
  community_settings_server_err_admin_required,
} from "#paraglide/messages/community_settings_server_err_admin_required"
import {
  community_settings_server_err_category_not_found,
} from "#paraglide/messages/community_settings_server_err_category_not_found"
import {
  community_settings_server_err_member_not_found,
} from "#paraglide/messages/community_settings_server_err_member_not_found"
import {
  community_settings_server_err_not_member,
} from "#paraglide/messages/community_settings_server_err_not_member"
import type { FeatureErrorMap } from "@/lib/errors"

function numericParam(params: ApiErrorParams | undefined, key: string, fallback: number): number {
  const value = params?.[key]
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

export const CHANNEL_ERROR_MAP: FeatureErrorMap = {
  admin_already_has_write: () => community_channels_err_admin_already_has_write(),
  admin_permission_required: () => community_settings_server_err_admin_required(),
  bot_private_channel_restricted: () => community_channels_err_bot_private_restricted(),
  cannot_remove_channel_creator: () => community_channels_err_cannot_remove_creator(),
  cannot_remove_group_owner: () => community_channels_err_cannot_remove_group_owner(),
  category_not_found: () => community_settings_server_err_category_not_found(),
  channel_archived: () => community_channels_err_archived(),
  channel_last_member: () => community_channels_err_last_member(),
  channel_name_exists: () => community_channels_err_name_exists(),
  channel_name_length: (params) =>
    community_channels_err_name_length({
      max: numericParam(params, "max", MAX_CHANNEL_NAME_LENGTH),
    }),
  channel_name_required: () => community_channels_err_name_required(),
  channel_not_found: () => community_channels_err_not_found(),
  channel_not_private: () => community_channels_err_not_private(),
  channel_privacy_boundary: () => community_channels_err_privacy_boundary(),
  channel_read_only: () => community_channels_err_read_only(),
  channel_topic_too_long: (params) =>
    community_channels_err_topic_too_long({
      max: numericParam(params, "max", MAX_CHANNEL_TOPIC_LENGTH),
    }),
  dm_cannot_leave: () => community_channels_err_dm_cannot_leave(),
  forum_delete_opener_instead: () => community_channels_err_forum_delete_opener(),
  forum_post_cannot_rename: () => community_channels_err_forum_post_cannot_rename(),
  forum_tag_too_long: (params) =>
    community_channels_err_forum_tag_too_long({
      max: numericParam(params, "max", MAX_FORUM_TAG_LENGTH),
    }),
  group_full: (params) =>
    community_channels_group_member_limit({
      max: numericParam(params, "max", MAX_GROUP_DM_MEMBERS),
    }),
  group_last_member: () => community_channels_group_leave_last_member(),
  member_not_found: () => community_settings_server_err_member_not_found(),
  message_already_pinned: () => community_channels_err_already_pinned(),
  message_not_found: () => community_channels_err_message_not_found(),
  not_server_member: () => community_settings_server_err_not_member(),
  participant_not_found: () => community_channels_err_participant_not_found(),
  permission_override_not_found: () => community_channels_err_perm_override_not_found(),
  poster_grant_not_found: () => community_channels_err_poster_grant_not_found(),
  public_channel_cannot_leave: () => community_channels_err_public_cannot_leave(),
  thread_not_found: () => community_channels_err_thread_not_found(),
  user_lacks_private_channel_access: () => community_channels_err_user_no_private_access(),
  user_not_in_parent_channel: () => community_channels_err_user_not_in_parent(),
}
