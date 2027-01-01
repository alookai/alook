import {
  community_schedule_err_channel_archived,
} from "#paraglide/messages/community_schedule_err_channel_archived"
import {
  community_schedule_err_event_not_found,
} from "#paraglide/messages/community_schedule_err_event_not_found"
import {
  community_schedule_err_invalid_range,
} from "#paraglide/messages/community_schedule_err_invalid_range"
import {
  community_schedule_err_limit_reached,
} from "#paraglide/messages/community_schedule_err_limit_reached"
import {
  community_schedule_err_server_read_only,
} from "#paraglide/messages/community_schedule_err_server_read_only"
import {
  community_schedule_err_source_not_found,
} from "#paraglide/messages/community_schedule_err_source_not_found"
import { errors_core_no_permission } from "#paraglide/messages/errors_core_no_permission"
import type { FeatureErrorMap } from "@/lib/errors"

export const SCHEDULE_ERROR_MAP: FeatureErrorMap = {
  channel_archived: () => community_schedule_err_channel_archived(),
  invalid_schedule_range: () => community_schedule_err_invalid_range(),
  schedule_creator_bot_only: () => errors_core_no_permission(),
  schedule_event_not_found: () => community_schedule_err_event_not_found(),
  schedule_limit_reached: () => community_schedule_err_limit_reached(),
  schedule_source_forbidden: () => errors_core_no_permission(),
  schedule_source_message_not_found: () => community_schedule_err_source_not_found(),
  schedule_source_not_found: () => community_schedule_err_source_not_found(),
  server_read_only: () => community_schedule_err_server_read_only(),
}
