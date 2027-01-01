export type UnmappedErrorSurface = "api" | "tauri_ipc"

const STRICT_LOWER_SNAKE_RE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/
const MAX_INPUT_CODE_LENGTH = 64
const MAX_ANALYTICS_SLUG_LENGTH = 48
const MAX_REPORTED_PER_SESSION = 32

const reportedKeys = new Set<string>()

function validateAndClampUnmappedCode(rawCode: string | null | undefined): string | null {
  if (typeof rawCode !== "string") return null
  if (rawCode.length < 2 || rawCode.length > MAX_INPUT_CODE_LENGTH) return null
  if (!STRICT_LOWER_SNAKE_RE.test(rawCode)) return null
  const clamped =
    rawCode.length <= MAX_ANALYTICS_SLUG_LENGTH
      ? rawCode
      : rawCode.slice(0, MAX_ANALYTICS_SLUG_LENGTH).replace(/_+$/, "")
  if (clamped.length < 2 || !STRICT_LOWER_SNAKE_RE.test(clamped)) return null
  return clamped
}

export function reportUnmappedErrorCode(
  surface: UnmappedErrorSurface,
  rawCode: string | null | undefined,
): void {
  if (typeof window === "undefined") return
  const clampedCode = validateAndClampUnmappedCode(rawCode)
  if (!clampedCode) return
  if (reportedKeys.size >= MAX_REPORTED_PER_SESSION) return
  const dedupeKey = `${surface}:${clampedCode}`
  if (reportedKeys.has(dedupeKey)) return
  reportedKeys.add(dedupeKey)
  void import("@/lib/analytics-foundation")
    .then(({ trackAnalyticsEvent }) => {
      trackAnalyticsEvent({
        kind: "operation",
        name: "error.unmapped_code",
        surface,
        target: clampedCode,
        outcome: "error",
        errorCode: "unmapped_code",
      })
    })
    .catch(() => {})
}

export function resetUnmappedErrorCodeTelemetryForTests(): void {
  reportedKeys.clear()
}
