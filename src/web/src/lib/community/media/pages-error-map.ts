import { community_pages_artifact_temp_desc } from "#paraglide/messages/community_pages_artifact_temp_desc"
import { community_pages_bridge_send_unavailable } from "#paraglide/messages/community_pages_bridge_send_unavailable"
import { community_pages_doc_updated_elsewhere } from "#paraglide/messages/community_pages_doc_updated_elsewhere"
import {
  community_pages_err_asset_invalid_type,
} from "#paraglide/messages/community_pages_err_asset_invalid_type"
import {
  community_pages_err_asset_limit_reached,
} from "#paraglide/messages/community_pages_err_asset_limit_reached"
import { community_pages_err_asset_too_large } from "#paraglide/messages/community_pages_err_asset_too_large"
import { community_pages_err_not_found } from "#paraglide/messages/community_pages_err_not_found"
import { community_pages_err_read_only } from "#paraglide/messages/community_pages_err_read_only"
import {
  community_pages_err_send_text_required,
} from "#paraglide/messages/community_pages_err_send_text_required"
import { community_pages_err_theme_too_large } from "#paraglide/messages/community_pages_err_theme_too_large"
import { errors_core_no_permission } from "#paraglide/messages/errors_core_no_permission"
import { errors_core_rate_limited } from "#paraglide/messages/errors_core_rate_limited"
import type { FeatureErrorMap } from "@/lib/errors"

export const PAGES_ERROR_MAP: FeatureErrorMap = {
  doc_content_not_found: () => community_pages_err_not_found(),
  doc_etag_conflict: () => community_pages_doc_updated_elsewhere(),
  doc_not_found: () => community_pages_err_not_found(),
  doc_read_only: () => community_pages_err_read_only(),
  page_asset_invalid_type: () => community_pages_err_asset_invalid_type(),
  page_asset_limit_reached: () => community_pages_err_asset_limit_reached(),
  page_asset_not_found: () => community_pages_err_not_found(),
  page_asset_too_large: () => community_pages_err_asset_too_large(),
  page_host_unavailable: () => community_pages_artifact_temp_desc(),
  page_kv_owner_only: () => errors_core_no_permission(),
  page_kv_rate_limited: () => errors_core_rate_limited(),
  page_mutation_forbidden: () => errors_core_no_permission(),
  page_not_found: () => community_pages_err_not_found(),
  page_notify_unavailable: () => community_pages_bridge_send_unavailable(),
  page_open_rate_limited: () => errors_core_rate_limited(),
  page_read_only: () => community_pages_err_read_only(),
  page_send_rate_limited: () => errors_core_rate_limited(),
  page_send_text_required: () => community_pages_err_send_text_required(),
  slide_theme_too_large: () => community_pages_err_theme_too_large(),
}
