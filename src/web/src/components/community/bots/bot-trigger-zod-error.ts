import * as m from "#paraglide/messages"
import {
  BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC,
  BOT_WEBHOOK_COALESCE_MIN_WINDOW_SEC,
  BOT_WEBHOOK_NAME_MAX_LENGTH,
  BOT_WEBHOOK_PAYLOAD_FILTER_MAX_DEPTH,
  BOT_WEBHOOK_PAYLOAD_FILTER_MAX_LIST_ITEMS,
  BOT_WEBHOOK_PAYLOAD_FILTER_MAX_RULES,
  BOT_WEBHOOK_PAYLOAD_FILTER_PATH_MAX_LENGTH,
  BOT_WEBHOOK_SECRET_MAX_LENGTH,
  BOT_WEBHOOK_SECRET_MIN_LENGTH,
} from "@alook/shared"

export type StructuralZodIssue = {
  readonly code: string
  readonly path: ReadonlyArray<PropertyKey>
}

const PATH_SEGMENT_RE = /^[a-zA-Z0-9_-]+$/
const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"])

export function formatBotWebhookPathZodError(
  rawPath: string,
  issues: readonly StructuralZodIssue[],
): string {
  const trimmed = rawPath.trim()
  const first = issues[0]
  if (trimmed.length === 0 || first?.code === "too_small") {
    return m.community_bots_webhook_err_path_required()
  }
  if (trimmed.length > BOT_WEBHOOK_PAYLOAD_FILTER_PATH_MAX_LENGTH || first?.code === "too_big") {
    return m.community_bots_webhook_err_path_max({ max: BOT_WEBHOOK_PAYLOAD_FILTER_PATH_MAX_LENGTH })
  }
  const segments = trimmed.split(".")
  if (segments.length > BOT_WEBHOOK_PAYLOAD_FILTER_MAX_DEPTH) {
    return m.community_bots_webhook_err_path_depth({ max: BOT_WEBHOOK_PAYLOAD_FILTER_MAX_DEPTH })
  }
  for (const seg of segments) {
    if (!PATH_SEGMENT_RE.test(seg)) {
      return m.community_bots_webhook_err_path_chars()
    }
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
      return m.community_bots_webhook_err_path_forbidden()
    }
  }
  return m.community_bots_webhook_err_invalid_path()
}

export function formatBotWebhookSecretZodError(
  issues: readonly StructuralZodIssue[],
  shortFallback: string,
): string {
  const first = issues[0]
  if (first?.code === "too_big") {
    return m.community_bots_webhook_err_key_max({ max: BOT_WEBHOOK_SECRET_MAX_LENGTH })
  }
  return shortFallback
}

export function formatBotWebhookRulesZodError(
  issues: readonly StructuralZodIssue[],
): string {
  const first = issues[0]
  if (!first) return m.community_bots_webhook_err_check_rules()
  if (first.path[0] === "rules" && first.path.length === 1) {
    if (first.code === "too_small") return m.community_bots_webhook_err_rules_min()
    if (first.code === "too_big") {
      return m.community_bots_webhook_err_rules_max({ max: BOT_WEBHOOK_PAYLOAD_FILTER_MAX_RULES })
    }
  }
  if (first.path.includes("value") && first.code === "too_big") {
    return m.community_bots_webhook_err_values_max({ max: BOT_WEBHOOK_PAYLOAD_FILTER_MAX_LIST_ITEMS })
  }
  return m.community_bots_webhook_err_check_rules()
}

export function formatBotWebhookCoalesceZodError(
  issues: readonly StructuralZodIssue[],
): string {
  const first = issues[0]
  if (!first) return m.community_bots_webhook_err_duplicate_settings()
  if (first.path[0] === "windowSec") {
    return m.community_bots_webhook_err_cooldown_seconds({
      min: BOT_WEBHOOK_COALESCE_MIN_WINDOW_SEC,
      max: BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC,
    })
  }
  if (first.path[0] === "keyPath") {
    return m.community_bots_webhook_err_invalid_path()
  }
  return m.community_bots_webhook_err_duplicate_settings()
}

export function formatBotWebhookFormZodError(
  issues: readonly StructuralZodIssue[],
): string {
  const first = issues[0]
  if (!first) return m.community_bots_webhook_err_check_fields()
  const root = first.path[0]
  if (root === "name") {
    return first.code === "too_big"
      ? m.community_bots_webhook_err_name_max({ max: BOT_WEBHOOK_NAME_MAX_LENGTH })
      : m.community_bots_form_name_required()
  }
  if (root === "signingSecret") {
    return formatBotWebhookSecretZodError(
      [first],
      m.community_social_bot_trigger_err_security_key_min({ min: BOT_WEBHOOK_SECRET_MIN_LENGTH }),
    )
  }
  if (root === "eventFilter") {
    return m.community_bots_webhook_err_event_name()
  }
  if (root === "payloadFilter") {
    return formatBotWebhookRulesZodError([{ code: first.code, path: first.path.slice(1) }])
  }
  if (root === "coalesce") {
    return formatBotWebhookCoalesceZodError([{ code: first.code, path: first.path.slice(1) }])
  }
  if (first.path.length === 0 && first.code === "custom") {
    return m.community_bots_webhook_err_update_empty()
  }
  return m.community_bots_webhook_err_check_fields()
}
