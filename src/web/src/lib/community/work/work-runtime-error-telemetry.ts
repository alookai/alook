import { sanitizeClientErrorSlug } from "@alook/shared/client-errors"
import { reportClientError } from "@alook/shared/client-errors/collector"

const MAX_TRACKED_ENTRIES = 128
const reportedTurnIds = new Set<string>()
const reportedErrorSignatures = new Set<string>()

function trackBounded(set: Set<string>, key: string): void {
  set.add(key)
  if (set.size > MAX_TRACKED_ENTRIES) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
}

export function reportWorkAgentRuntimeError(params: {
  runtime?: string | null
  error?: string | null
  channelId?: string | null
  turnId?: string | null
}): boolean {
  const displayedCopy = typeof params.error === "string" ? params.error.trim() : ""
  if (!displayedCopy) return false

  const turnId = typeof params.turnId === "string" && params.turnId.trim() ? params.turnId.trim() : null
  if (turnId && reportedTurnIds.has(turnId)) return false

  const backendSlug = sanitizeClientErrorSlug(params.runtime ?? undefined) || "unknown"
  const channelId = typeof params.channelId === "string" ? params.channelId : ""
  const signature = `${channelId}\0${backendSlug}\0${displayedCopy.slice(0, 128)}`
  if (reportedErrorSignatures.has(signature)) {
    if (turnId) trackBounded(reportedTurnIds, turnId)
    return false
  }

  if (turnId) trackBounded(reportedTurnIds, turnId)
  trackBounded(reportedErrorSignatures, signature)

  return reportClientError(displayedCopy, {
    kind: "agent_runtime_error",
    boundary: "work_thread_runtime",
    code: backendSlug,
    noStack: true,
  })
}

export function clearReportedWorkRuntimeErrors(): void {
  reportedTurnIds.clear()
  reportedErrorSignatures.clear()
}
