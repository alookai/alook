import type { PiiResult, PiiSnapshot } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import type { BotPiiState } from "@/hooks/community/use-bot-pii"
import type { PresenceMachineEventContext } from "./handler-context"

function formatPreviewError(
  code: Extract<PiiResult, { status: "error" }>["code"],
  pluginId: string | undefined,
  snapshot: PiiSnapshot | undefined,
): string {
  const pluginName = pluginId ? snapshot?.plugins.find((plugin) => plugin.id === pluginId)?.name : undefined
  const target = pluginName ? `Filter “${pluginName}”` : "A privacy filter"
  switch (code) {
    case "PII_INVALID_RESULT":
      return `${target} isn't working properly. Turn it off or edit it, then try again.`
    case "PII_PLUGIN_TIMEOUT":
      return `${target} timed out. Disable or simplify it and try again.`
    case "PII_INVALID_SOURCE":
      return `${target} has a setup error. Turn it off or fix it, then try again.`
    default:
      return pluginName
        ? `${target} failed while checking this message. Disable or update it and try again.`
        : "The filters could not process this message. Check the filters and try again."
  }
}

export function handleBotPii(event: { machineId: string; botId: string; requestId: string; result: PiiResult }, { queryClient }: PresenceMachineEventContext) {
  const key = communityKeys.botPii(event.machineId, event.botId)
  const pending = queryClient.getQueryData<BotPiiState>(key)
  if (pending?.status !== "pending" || pending.requestId !== event.requestId) return
  const result = event.result
  const preview = pending.operation === "preview"
  if (result.status === "complete") {
    const hasVerdict = result.output !== undefined || result.triggeredFilters !== undefined
    queryClient.setQueryData<BotPiiState>(key, {
      requestId: event.requestId, operation: pending.operation, snapshot: result.snapshot,
      status: preview && !hasVerdict ? "error" : "complete",
      output: preview ? result.output : undefined,
      triggeredFilters: preview && hasVerdict ? result.triggeredFilters : undefined,
      error: preview && !hasVerdict ? "Could not read the test result. Run it again." : undefined,
    })
    return
  }
  const snapshot = result.snapshot ?? pending.snapshot
  queryClient.setQueryData<BotPiiState>(key, {
    requestId: event.requestId, operation: pending.operation, status: "error", snapshot,
    uncertain: !preview && !result.snapshot,
    error: result.code === "PII_CONFLICT" ? "Filters changed elsewhere. Review the updated list and try again."
      : result.code === "PII_PLUGIN_NOT_FOUND" ? "This filter was removed. Reload to refresh the list."
      : preview ? formatPreviewError(result.code, result.pluginId, snapshot)
      : "Filters are unavailable. Reload to try again.",
  })
}
