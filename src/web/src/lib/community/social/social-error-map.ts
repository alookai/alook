import { community_shell_invite_err_banned } from "#paraglide/messages/community_shell_invite_err_banned"
import { community_social_err_already_friends } from "#paraglide/messages/community_social_err_already_friends"
import { community_social_err_already_resolved } from "#paraglide/messages/community_social_err_already_resolved"
import { community_social_err_cannot_friend_self } from "#paraglide/messages/community_social_err_cannot_friend_self"
import {
  community_social_err_cannot_remove_household_bot,
} from "#paraglide/messages/community_social_err_cannot_remove_household_bot"
import {
  community_social_err_friendship_not_found,
} from "#paraglide/messages/community_social_err_friendship_not_found"
import {
  community_social_err_invite_already_member,
} from "#paraglide/messages/community_social_err_invite_already_member"
import { community_social_err_invite_max_uses } from "#paraglide/messages/community_social_err_invite_max_uses"
import {
  community_social_err_owner_approval_required,
} from "#paraglide/messages/community_social_err_owner_approval_required"
import {
  community_social_err_request_already_sent,
} from "#paraglide/messages/community_social_err_request_already_sent"
import {
  community_social_err_request_not_pending,
} from "#paraglide/messages/community_social_err_request_not_pending"
import { community_social_err_server_not_found } from "#paraglide/messages/community_social_err_server_not_found"
import { community_social_err_user_not_found } from "#paraglide/messages/community_social_err_user_not_found"
import {
  community_social_invite_expired_or_invalid,
} from "#paraglide/messages/community_social_invite_expired_or_invalid"
import { errors_core_blocked } from "#paraglide/messages/errors_core_blocked"
import { errors_core_no_permission } from "#paraglide/messages/errors_core_no_permission"
import { errors_core_rate_limited } from "#paraglide/messages/errors_core_rate_limited"
import type { FeatureErrorMap } from "@/lib/errors"

export const INVITE_ERROR_MAP: FeatureErrorMap = {
  invite_already_member: () => community_social_err_invite_already_member(),
  invite_expired: () => community_social_invite_expired_or_invalid(),
  invite_invalid_or_expired: () => community_social_invite_expired_or_invalid(),
  invite_join_rate_limited: () => errors_core_rate_limited(),
  invite_max_uses_reached: () => community_social_err_invite_max_uses(),
  invite_not_found: () => community_social_invite_expired_or_invalid(),
  server_banned: () => community_shell_invite_err_banned(),
  server_not_found: () => community_social_err_server_not_found(),
}

export const FRIENDS_ERROR_MAP: FeatureErrorMap = {
  already_friends: () => community_social_err_already_friends(),
  already_resolved: () => community_social_err_already_resolved(),
  blocked: () => errors_core_blocked(),
  cannot_friend_self: () => community_social_err_cannot_friend_self(),
  cannot_remove_household_bot: () => community_social_err_cannot_remove_household_bot(),
  forbidden: () => errors_core_no_permission(),
  friend_accept_forbidden: () => errors_core_no_permission(),
  friend_cancel_forbidden: () => errors_core_no_permission(),
  friend_owner_approval_required: () => community_social_err_owner_approval_required(),
  friend_request_already_sent: () => community_social_err_request_already_sent(),
  friend_request_not_pending: () => community_social_err_request_not_pending(),
  friendship_not_found: () => community_social_err_friendship_not_found(),
  friendship_not_participant: () => errors_core_no_permission(),
  user_not_found: () => community_social_err_user_not_found(),
}
