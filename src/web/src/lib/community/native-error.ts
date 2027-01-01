export type ParsedTauriCommandError = {
  code: string | null
  message: string
  params?: Record<string, string | number | boolean>
}

const UNSAFE_PARAM_KEYS = new Set(["__proto__", "constructor", "prototype"])

const OUTDATED_NATIVE_ERROR_RE = new RegExp(
  [
    "command\\s+\\S+\\s+not\\s+found",
    "command\\s+\\S+\\s+not\\s+allowed\\s+by\\s+acl",
    "command\\s+not\\s+allowed\\s+on\\s+any\\s+window",
    "not allowed\\.\\s*command not found",
    "not allowed on window",
    "invalid args",
    "missing field",
    "binary ipc",
    "window\\.__TAURI__(?:\\.core\\.invoke)?\\s+not\\s+available",
    "tauriInvoke called outside of Tauri context",
  ].join("|"),
  "i",
)

function extractSafeParams(raw: unknown): Record<string, string | number | boolean> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const safe: Record<string, string | number | boolean> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (UNSAFE_PARAM_KEYS.has(key)) continue
    if (typeof value === "string" || typeof value === "boolean") {
      safe[key] = value
      count += 1
    } else if (typeof value === "number" && Number.isFinite(value)) {
      safe[key] = value
      count += 1
    }
  }
  return count > 0 ? safe : undefined
}

function parseStructuredRecord(record: Record<string, unknown>): ParsedTauriCommandError | null {
  if (typeof record.code !== "string") return null
  const code = record.code.trim()
  if (!code) return null
  const message = typeof record.message === "string" ? record.message : ""
  const params = extractSafeParams(record.params)
  return params ? { code, message, params } : { code, message }
}

function parseJsonStructuredString(raw: string): ParsedTauriCommandError | null {
  const trimmed = raw.trim()
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null
  try {
    const decoded: unknown = JSON.parse(trimmed)
    if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return null
    return parseStructuredRecord(decoded as Record<string, unknown>)
  } catch {
    return null
  }
}

export function parseTauriCommandError(error: unknown): ParsedTauriCommandError {
  if (typeof error === "string") {
    return parseJsonStructuredString(error) ?? { code: null, message: error }
  }
  if (error instanceof Error) {
    const coded = parseStructuredRecord(error as unknown as Record<string, unknown>)
    if (coded) return coded
    return parseJsonStructuredString(error.message) ?? { code: null, message: error.message }
  }
  if (typeof error === "object" && error !== null && !Array.isArray(error)) {
    const record = error as Record<string, unknown>
    const structured = parseStructuredRecord(record)
    if (structured) return structured
    if (typeof record.message === "string") {
      return parseJsonStructuredString(record.message) ?? { code: null, message: record.message }
    }
  }
  return { code: null, message: "" }
}

export function isOutdatedNativeError(error: unknown): boolean {
  const { message } = parseTauriCommandError(error)
  return OUTDATED_NATIVE_ERROR_RE.test(message)
}
