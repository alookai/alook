import type { PiiResult, PiiSnapshot } from "@alook/shared"
import { community_bots_pii_error_conflict } from "#paraglide/messages/community_bots_pii_error_conflict"
import { community_bots_pii_error_not_found } from "#paraglide/messages/community_bots_pii_error_not_found"
import { community_bots_pii_error_unavailable } from "#paraglide/messages/community_bots_pii_error_unavailable"
import {
  community_bots_pii_preview_failed_generic,
} from "#paraglide/messages/community_bots_pii_preview_failed_generic"
import {
  community_bots_pii_preview_failed_named,
} from "#paraglide/messages/community_bots_pii_preview_failed_named"
import {
  community_bots_pii_preview_invalid_result_generic,
} from "#paraglide/messages/community_bots_pii_preview_invalid_result_generic"
import {
  community_bots_pii_preview_invalid_result_named,
} from "#paraglide/messages/community_bots_pii_preview_invalid_result_named"
import {
  community_bots_pii_preview_invalid_source_generic,
} from "#paraglide/messages/community_bots_pii_preview_invalid_source_generic"
import {
  community_bots_pii_preview_invalid_source_named,
} from "#paraglide/messages/community_bots_pii_preview_invalid_source_named"
import {
  community_bots_pii_preview_timeout_generic,
} from "#paraglide/messages/community_bots_pii_preview_timeout_generic"
import {
  community_bots_pii_preview_timeout_named,
} from "#paraglide/messages/community_bots_pii_preview_timeout_named"
import {
  community_bots_pii_preview_unreadable,
} from "#paraglide/messages/community_bots_pii_preview_unreadable"
import { communityKeys } from "@/lib/query-keys"
import type { BotPiiState } from "@/hooks/community/use-bot-pii"
import type { PresenceMachineEventContext } from "./handler-context"

function formatPreviewError(
  code: Extract<PiiResult, { status: "error" }>["code"],
  pluginId: string | undefined,
  snapshot: PiiSnapshot | undefined,
): string {
  const name = pluginId ? snapshot?.plugins.find((plugin) => plugin.id === pluginId)?.name : undefined
  switch (code) {
    case "PII_INVALID_RESULT":
      return name
        ? community_bots_pii_preview_invalid_result_named({ name })
        : community_bots_pii_preview_invalid_result_generic()
    case "PII_PLUGIN_TIMEOUT":
      return name
        ? community_bots_pii_preview_timeout_named({ name })
        : community_bots_pii_preview_timeout_generic()
    case "PII_INVALID_SOURCE":
      return name
        ? community_bots_pii_preview_invalid_source_named({ name })
        : community_bots_pii_preview_invalid_source_generic()
    default:
      return name
        ? community_bots_pii_preview_failed_named({ name })
        : community_bots_pii_preview_failed_generic()
  }
}

export function handleBotPii(
  event: { machineId: string; botId: string; requestId: string; result: PiiResult },
  { queryClient }: PresenceMachineEventContext,
) {
  const key = communityKeys.botPii(event.machineId, event.botId)
  const pending = queryClient.getQueryData<BotPiiState>(key)
  if (pending?.status !== "pending" || pending.requestId !== event.requestId) return
  const result = event.result
  const preview = pending.operation === "preview"
  if (result.status === "complete") {
    const hasVerdict = result.output !== undefined || result.triggeredFilters !== undefined
    queryClient.setQueryData<BotPiiState>(key, {
      requestId: event.requestId,
      operation: pending.operation,
      snapshot: result.snapshot,
      status: preview && !hasVerdict ? "error" : "complete",
      output: preview ? result.output : undefined,
      triggeredFilters: preview && hasVerdict ? result.triggeredFilters : undefined,
      error: preview && !hasVerdict ? community_bots_pii_preview_unreadable() : undefined,
    })
    return
  }
  const snapshot = result.snapshot ?? pending.snapshot
  queryClient.setQueryData<BotPiiState>(key, {
    requestId: event.requestId,
    operation: pending.operation,
    status: "error",
    snapshot,
    uncertain: !preview && !result.snapshot,
    error: result.code === "PII_CONFLICT"
      ? community_bots_pii_error_conflict()
      : result.code === "PII_PLUGIN_NOT_FOUND"
        ? community_bots_pii_error_not_found()
        : preview
          ? formatPreviewError(result.code, result.pluginId, snapshot)
          : community_bots_pii_error_unavailable(),
  })
}
