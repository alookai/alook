import {
  API_ERROR_DOMAIN_CODE_RE,
  API_ERROR_MAX_PARAM_STRING_LEN,
  API_ERROR_MAX_PARAMS,
  API_ERROR_PARAM_KEY_RE,
  type ApiErrorParams,
} from "@alook/shared"

const LEGACY_UPPER_ERROR_CODE_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/

export function normalizeApiDomainCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (trimmed.length < 2 || trimmed.length > 64) return undefined
  return API_ERROR_DOMAIN_CODE_RE.test(trimmed) ? trimmed : undefined
}

export function extractLegacyErrorCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined
  const trimmed = raw.trim()
  if (trimmed.length < 2 || trimmed.length > 64) return undefined
  return LEGACY_UPPER_ERROR_CODE_RE.test(trimmed) ? trimmed : undefined
}

export function sanitizeApiErrorParams(raw: unknown): ApiErrorParams | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined
  const out: Record<string, string | number | boolean> = {}
  let count = 0
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= API_ERROR_MAX_PARAMS) break
    if (!API_ERROR_PARAM_KEY_RE.test(key)) continue
    if (typeof value === "boolean") {
      out[key] = value
      count += 1
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value
      count += 1
    } else if (typeof value === "string") {
      out[key] = value.slice(0, API_ERROR_MAX_PARAM_STRING_LEN)
      count += 1
    }
  }
  return count > 0 ? out : undefined
}

export function buildApiErrorBody(
  code: string,
  message: string,
  params?: ApiErrorParams,
): { error: string; code: string; params?: ApiErrorParams } {
  const sanitized = sanitizeApiErrorParams(params)
  return {
    error: message,
    code,
    ...(sanitized ? { params: sanitized } : {}),
  }
}

export function apiErrorResponse(
  status: number,
  code: string,
  message: string,
  params?: ApiErrorParams,
  headers?: HeadersInit,
): Response {
  return Response.json(buildApiErrorBody(code, message, params), {
    status,
    ...(headers ? { headers } : {}),
  })
}
