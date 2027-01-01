import type { ApiErrorParams } from "@alook/sdk/errors"
import {
  MAX_ACTIVE_INVITES_PER_SERVER,
  MAX_CATEGORIES_PER_SERVER,
  MAX_CATEGORY_NAME_LENGTH,
  MAX_INVITE_EXPIRY_DAYS,
  MAX_INVITE_MAX_USES,
  MAX_SERVER_BAN_REASON_LENGTH,
  MAX_SERVER_DESCRIPTION_LENGTH,
  MAX_SERVER_NAME_LENGTH,
  MIN_INVITE_MAX_USES,
} from "@alook/shared"
import {
  community_channels_err_privacy_boundary,
} from "#paraglide/messages/community_channels_err_privacy_boundary"
import {
  community_settings_server_err_admin_required,
} from "#paraglide/messages/community_settings_server_err_admin_required"
import {
  community_settings_server_err_ban_not_found,
} from "#paraglide/messages/community_settings_server_err_ban_not_found"
import {
  community_settings_server_err_ban_reason_too_long,
} from "#paraglide/messages/community_settings_server_err_ban_reason_too_long"
import {
  community_settings_server_err_bot_not_in_server,
} from "#paraglide/messages/community_settings_server_err_bot_not_in_server"
import {
  community_settings_server_err_cannot_ban_owner,
} from "#paraglide/messages/community_settings_server_err_cannot_ban_owner"
import {
  community_settings_server_err_cannot_ban_self,
} from "#paraglide/messages/community_settings_server_err_cannot_ban_self"
import {
  community_settings_server_err_cannot_change_own_role,
} from "#paraglide/messages/community_settings_server_err_cannot_change_own_role"
import {
  community_settings_server_err_cannot_change_owner_role,
} from "#paraglide/messages/community_settings_server_err_cannot_change_owner_role"
import {
  community_settings_server_err_cannot_kick_owner,
} from "#paraglide/messages/community_settings_server_err_cannot_kick_owner"
import {
  community_settings_server_err_cannot_kick_self,
} from "#paraglide/messages/community_settings_server_err_cannot_kick_self"
import {
  community_settings_server_err_cannot_promote_bot,
} from "#paraglide/messages/community_settings_server_err_cannot_promote_bot"
import {
  community_settings_server_err_cannot_promote_ineligible,
} from "#paraglide/messages/community_settings_server_err_cannot_promote_ineligible"
import {
  community_settings_server_err_category_limit_reached,
} from "#paraglide/messages/community_settings_server_err_category_limit_reached"
import {
  community_settings_server_err_category_name_exists,
} from "#paraglide/messages/community_settings_server_err_category_name_exists"
import {
  community_settings_server_err_category_name_length,
} from "#paraglide/messages/community_settings_server_err_category_name_length"
import {
  community_settings_server_err_category_name_required,
} from "#paraglide/messages/community_settings_server_err_category_name_required"
import {
  community_settings_server_err_category_not_empty,
} from "#paraglide/messages/community_settings_server_err_category_not_empty"
import {
  community_settings_server_err_category_not_found,
} from "#paraglide/messages/community_settings_server_err_category_not_found"
import {
  community_settings_server_err_category_order_conflict,
} from "#paraglide/messages/community_settings_server_err_category_order_conflict"
import {
  community_settings_server_err_description_too_long,
} from "#paraglide/messages/community_settings_server_err_description_too_long"
import {
  community_settings_server_err_icon_conflict,
} from "#paraglide/messages/community_settings_server_err_icon_conflict"
import {
  community_settings_server_err_invite_expiry_out_of_range,
} from "#paraglide/messages/community_settings_server_err_invite_expiry_out_of_range"
import {
  community_settings_server_err_invite_invalid_max_uses,
} from "#paraglide/messages/community_settings_server_err_invite_invalid_max_uses"
import {
  community_settings_server_err_invite_limit_reached,
} from "#paraglide/messages/community_settings_server_err_invite_limit_reached"
import {
  community_settings_server_err_machine_offline,
} from "#paraglide/messages/community_settings_server_err_machine_offline"
import {
  community_settings_server_err_member_not_found,
} from "#paraglide/messages/community_settings_server_err_member_not_found"
import {
  community_settings_server_err_name_length,
} from "#paraglide/messages/community_settings_server_err_name_length"
import {
  community_settings_server_err_name_required,
} from "#paraglide/messages/community_settings_server_err_name_required"
import {
  community_settings_server_err_name_reserved,
} from "#paraglide/messages/community_settings_server_err_name_reserved"
import {
  community_settings_server_err_not_found,
} from "#paraglide/messages/community_settings_server_err_not_found"
import {
  community_settings_server_err_not_member,
} from "#paraglide/messages/community_settings_server_err_not_member"
import {
  community_settings_server_err_onboarding_bot_not_ready,
} from "#paraglide/messages/community_settings_server_err_onboarding_bot_not_ready"
import {
  community_settings_server_err_onboarding_missing_channels,
} from "#paraglide/messages/community_settings_server_err_onboarding_missing_channels"
import {
  community_settings_server_err_owner_cannot_leave,
} from "#paraglide/messages/community_settings_server_err_owner_cannot_leave"
import {
  community_settings_server_err_owner_only_ban_admin,
} from "#paraglide/messages/community_settings_server_err_owner_only_ban_admin"
import {
  community_settings_server_err_owner_only_change_admin_role,
} from "#paraglide/messages/community_settings_server_err_owner_only_change_admin_role"
import {
  community_settings_server_err_owner_only_delete,
} from "#paraglide/messages/community_settings_server_err_owner_only_delete"
import {
  community_settings_server_err_owner_only_remove_admin,
} from "#paraglide/messages/community_settings_server_err_owner_only_remove_admin"
import {
  community_settings_server_err_owner_only_transfer,
} from "#paraglide/messages/community_settings_server_err_owner_only_transfer"
import {
  community_settings_server_err_theme_pack_unavailable,
} from "#paraglide/messages/community_settings_server_err_theme_pack_unavailable"
import {
  community_settings_server_err_transfer_target_not_member,
} from "#paraglide/messages/community_settings_server_err_transfer_target_not_member"
import {
  community_settings_server_err_transfer_to_bot,
} from "#paraglide/messages/community_settings_server_err_transfer_to_bot"
import {
  community_settings_server_err_transfer_to_ineligible,
} from "#paraglide/messages/community_settings_server_err_transfer_to_ineligible"
import {
  community_settings_server_err_transfer_to_self,
} from "#paraglide/messages/community_settings_server_err_transfer_to_self"
import type { FeatureErrorMap } from "@/lib/errors"

function numericParam(params: ApiErrorParams | undefined, key: string, fallback: number): number {
  const value = params?.[key]
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

export const SERVER_ERROR_MAP: FeatureErrorMap = {
  admin_permission_required: () => community_settings_server_err_admin_required(),
  ban_not_found: () => community_settings_server_err_ban_not_found(),
  ban_reason_too_long: (params) =>
    community_settings_server_err_ban_reason_too_long({
      max: numericParam(params, "max", MAX_SERVER_BAN_REASON_LENGTH),
    }),
  bot_not_in_server: () => community_settings_server_err_bot_not_in_server(),
  cannot_ban_owner: () => community_settings_server_err_cannot_ban_owner(),
  cannot_ban_self: () => community_settings_server_err_cannot_ban_self(),
  cannot_change_own_role: () => community_settings_server_err_cannot_change_own_role(),
  cannot_change_owner_role: () => community_settings_server_err_cannot_change_owner_role(),
  cannot_kick_owner: () => community_settings_server_err_cannot_kick_owner(),
  cannot_kick_self: () => community_settings_server_err_cannot_kick_self(),
  cannot_promote_bot_to_admin: () => community_settings_server_err_cannot_promote_bot(),
  cannot_promote_ineligible_member: () => community_settings_server_err_cannot_promote_ineligible(),
  category_limit_reached: (params) =>
    community_settings_server_err_category_limit_reached({
      max: numericParam(params, "max", MAX_CATEGORIES_PER_SERVER),
    }),
  category_name_exists: () => community_settings_server_err_category_name_exists(),
  category_name_length: (params) =>
    community_settings_server_err_category_name_length({
      max: numericParam(params, "max", MAX_CATEGORY_NAME_LENGTH),
    }),
  category_name_required: () => community_settings_server_err_category_name_required(),
  category_not_empty: () => community_settings_server_err_category_not_empty(),
  category_not_found: () => community_settings_server_err_category_not_found(),
  category_order_conflict: () => community_settings_server_err_category_order_conflict(),
  channel_privacy_boundary: () => community_channels_err_privacy_boundary(),
  invite_expiry_out_of_range: (params) =>
    community_settings_server_err_invite_expiry_out_of_range({
      maxDays: numericParam(params, "maxDays", MAX_INVITE_EXPIRY_DAYS),
    }),
  invite_invalid_max_uses: (params) =>
    community_settings_server_err_invite_invalid_max_uses({
      min: numericParam(params, "min", MIN_INVITE_MAX_USES),
      max: numericParam(params, "max", MAX_INVITE_MAX_USES),
    }),
  machine_offline: () => community_settings_server_err_machine_offline(),
  member_not_found: () => community_settings_server_err_member_not_found(),
  not_server_member: () => community_settings_server_err_not_member(),
  onboarding_bot_not_ready: () => community_settings_server_err_onboarding_bot_not_ready(),
  onboarding_missing_public_channel: () => community_settings_server_err_onboarding_missing_channels(),
  onboarding_missing_tasks_forum: () => community_settings_server_err_onboarding_missing_channels(),
  onboarding_tasks_forum_must_be_public: () => community_settings_server_err_onboarding_missing_channels(),
  owner_only_ban_admin: () => community_settings_server_err_owner_only_ban_admin(),
  owner_only_change_admin_role: () => community_settings_server_err_owner_only_change_admin_role(),
  owner_only_remove_admin: () => community_settings_server_err_owner_only_remove_admin(),
  server_description_too_long: (params) =>
    community_settings_server_err_description_too_long({
      max: numericParam(params, "max", MAX_SERVER_DESCRIPTION_LENGTH),
    }),
  server_icon_conflict: () => community_settings_server_err_icon_conflict(),
  server_invite_limit_reached: (params) =>
    community_settings_server_err_invite_limit_reached({
      max: numericParam(params, "max", MAX_ACTIVE_INVITES_PER_SERVER),
    }),
  server_name_length: (params) =>
    community_settings_server_err_name_length({
      max: numericParam(params, "max", MAX_SERVER_NAME_LENGTH),
    }),
  server_name_required: () => community_settings_server_err_name_required(),
  server_name_reserved: () => community_settings_server_err_name_reserved(),
  server_not_found: () => community_settings_server_err_not_found(),
  server_owner_cannot_leave: () => community_settings_server_err_owner_cannot_leave(),
  server_owner_only_delete: () => community_settings_server_err_owner_only_delete(),
  server_owner_only_transfer: () => community_settings_server_err_owner_only_transfer(),
  server_theme_pack_unavailable: () => community_settings_server_err_theme_pack_unavailable(),
  server_transfer_target_not_member: () => community_settings_server_err_transfer_target_not_member(),
  server_transfer_to_bot: () => community_settings_server_err_transfer_to_bot(),
  server_transfer_to_ineligible_member: () => community_settings_server_err_transfer_to_ineligible(),
  server_transfer_to_self: () => community_settings_server_err_transfer_to_self(),
}
