import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import ts from "typescript"
import {
  compareCodePoint,
  isProductionSourcePath,
  lineOf,
  propName,
  scriptKindFor,
  unwrap,
  walkRepoFiles,
} from "./ast-scan-helpers"

export interface ApiUncoded4xxRatchet {
  schemaVersion: number
  policy: string
  maxUncoded4xxByFile: Record<string, number>
  legacyUpperErrorCodes: string[]
}

export interface ApiErrorCodeReport {
  scannedFileCount: number
  uncoded4xxByFile: Record<string, number>
  observedUpperCodes: string[]
  violations: string[]
}

// Protocol, webhook, daemon, automation, BetterAuth, and public-asset endpoints
// whose responses are non-user-facing or governed by external protocol shapes.
export const API_ERROR_PROTOCOL_EXCLUDED_EXACT = new Set([
  "src/api/src/index.ts",
  "src/api/src/middleware/api-error.ts",
  "src/api/src/middleware/community-contract.ts",
  "src/api/src/middleware/daemon-automation-auth.ts",
  "src/api/src/routes/attachment-preview.ts",
  "src/api/src/routes/auth.ts",
  "src/api/src/routes/client-errors.ts",
  "src/api/src/routes/cross-device-qr-helpers.ts",
  "src/api/src/routes/internal.ts",
  "src/api/src/routes/machines/remote-clones.ts",
  "src/api/src/routes/marketing.ts",
  "src/api/src/routes/native-oauth-web.ts",
  "src/api/src/routes/public-pages.ts",
  "src/api/src/routes/public-share.ts",
  "src/api/src/routes/public-spotlights.ts",
  "src/api/src/routes/public-theme-packs.ts",
  "src/api/src/routes/releases.ts",
  "src/api/src/routes/stripe-webhook.ts",
  "src/api/src/routes/webhooks.ts",
  "src/api/src/routes/ws-token.ts",
  "src/api/src/services/api-error.ts",
  "src/api/src/services/native-oauth.ts",
])

export const API_ERROR_PROTOCOL_EXCLUDED_PREFIXES = [
  "src/api/src/routes/daemon/",
  "src/api/src/routes/automation/",
] as const

// Frozen external daemon/CLI/SDK/owner-auth protocol codes + 6 BetterAuth/Turnstile codes.
export const FROZEN_EXTERNAL_AND_AUTH_UPPER_CODES = new Set([
  "BACKEND_NOT_FOUND",
  "BOT_NOT_FOUND",
  "DM_FORWARD_FORBIDDEN",
  "DOC_ETAG_CONFLICT",
  "FEEDBACK_TOO_LARGE",
  "INVALID_FEEDBACK",
  "MACHINE_OFFLINE",
  "OWNER_AUTH_REQUIRED",
  "OWNER_SIG_INVALID",
  "OWNER_SIG_REQUIRED",
  "OWNER_USER_MISMATCH",
  "PAYLOAD_TOO_LARGE",
  "PII_CONFLICT",
  "PII_PLUGIN_NOT_FOUND",
  "PII_UNAVAILABLE",
  "REQUEST_TOO_LARGE",
  "SECRETS_ENTERED_BY_OWNER_ON_APPROVAL",
  "ACCOUNT_DELETED",
  "RATE_LIMIT_EXCEEDED",
  "TOO_MANY_REQUESTS",
  "TURNSTILE_FAILED",
  "TURNSTILE_REQUIRED",
  "UNAUTHORIZED",
])

const UPPER_SNAKE_CODE_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/
const API_4XX_PREFILTER_RE =
  /\b(?:4\d\d|HTTPException|rateLimitExceededResponse|apiError|apiErrorResponse|code\s*:|error\s*:)\b/

export function isGuardedApiErrorFile(relPath: string): boolean {
  if (!relPath.startsWith("src/api/src/")) return false
  if (!isProductionSourcePath(relPath)) return false
  if (API_ERROR_PROTOCOL_EXCLUDED_EXACT.has(relPath)) return false
  if (API_ERROR_PROTOCOL_EXCLUDED_PREFIXES.some((prefix) => relPath.startsWith(prefix))) {
    return false
  }
  return true
}

function readNumericLiteral(node: ts.Node | undefined): number | null {
  if (!node || !ts.isExpression(node)) return null
  const inner = unwrap(node)
  return ts.isNumericLiteral(inner) ? Number(inner.text) : null
}

function readStringLiteral(node: ts.Node | undefined): string | null {
  if (!node || !ts.isExpression(node)) return null
  const inner = unwrap(node)
  return ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner) ? inner.text : null
}

function readStatusFromInit(node: ts.Node | undefined): number | null {
  if (!node || !ts.isExpression(node)) return null
  const inner = unwrap(node)
  if (!ts.isObjectLiteralExpression(inner)) return null
  for (const prop of inner.properties) {
    if (ts.isPropertyAssignment(prop) && propName(prop.name) === "status") {
      return readNumericLiteral(prop.initializer)
    }
  }
  return null
}

function inspectJsonBody(node: ts.Node | undefined): {
  hasCode: boolean
  upperCodes: string[]
} {
  if (!node || !ts.isExpression(node)) return { hasCode: false, upperCodes: [] }
  const inner = unwrap(node)
  if (!ts.isObjectLiteralExpression(inner)) return { hasCode: false, upperCodes: [] }
  let hasCode = false
  const upperCodes: string[] = []
  for (const prop of inner.properties) {
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "code") {
      hasCode = true
    } else if (ts.isPropertyAssignment(prop)) {
      const key = propName(prop.name)
      if (key === "code") {
        hasCode = true
        const val = readStringLiteral(prop.initializer)
        if (val && UPPER_SNAKE_CODE_RE.test(val)) upperCodes.push(val)
      } else if (key === "error") {
        const val = readStringLiteral(prop.initializer)
        if (val && UPPER_SNAKE_CODE_RE.test(val)) {
          hasCode = true
          upperCodes.push(val)
        }
      }
    }
  }
  return { hasCode, upperCodes }
}

export function scanApiErrorCodesInSource(
  file: string,
  source: string,
): { uncoded4xxCount: number; upperCodeHits: Array<{ line: number; code: string }> } {
  if (!API_4XX_PREFILTER_RE.test(source)) {
    return { uncoded4xxCount: 0, upperCodeHits: [] }
  }
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  let uncoded4xxCount = 0
  const upperCodeHits: Array<{ line: number; code: string }> = []

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const exprText = node.expression.getText(sf)
      if (exprText === "apiError" || exprText === "apiErrorResponse") {
        const codeArgIndex = exprText === "apiError" ? 2 : 1
        const codeStr = readStringLiteral(node.arguments[codeArgIndex])
        if (codeStr && UPPER_SNAKE_CODE_RE.test(codeStr)) {
          upperCodeHits.push({ line: lineOf(sf, node), code: codeStr })
        }
        ts.forEachChild(node, visit)
        return
      }

      let status: number | null = null
      let bodyArg: ts.Expression | undefined
      if (/^(?:c|ctx)\.(?:json|text|body|html)$/.test(exprText)) {
        bodyArg = node.arguments[0]
        status = readNumericLiteral(node.arguments[1]) ?? readStatusFromInit(node.arguments[1])
      } else if (exprText === "Response.json") {
        bodyArg = node.arguments[0]
        status = readStatusFromInit(node.arguments[1])
      } else if (exprText === "rateLimitExceededResponse") {
        status = 429
      }

      if (status !== null && status >= 400 && status < 500) {
        const bodyInfo = inspectJsonBody(bodyArg)
        if (!bodyInfo.hasCode) {
          uncoded4xxCount += 1
        }
        for (const code of bodyInfo.upperCodes) {
          upperCodeHits.push({ line: lineOf(sf, node), code })
        }
      }
    } else if (ts.isNewExpression(node)) {
      const exprText = node.expression.getText(sf)
      let status: number | null = null
      if (exprText === "Response") {
        status = readStatusFromInit(node.arguments?.[1])
      } else if (exprText === "HTTPException") {
        status = readNumericLiteral(node.arguments?.[0])
      }
      if (status !== null && status >= 400 && status < 500) {
        uncoded4xxCount += 1
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return { uncoded4xxCount, upperCodeHits }
}

export function validateApiErrorCodeContract(
  rootDir: string,
  ratchet: ApiUncoded4xxRatchet,
  options?: { filesOverride?: ReadonlyArray<{ file: string; source: string }> },
): ApiErrorCodeReport {
  const files = options?.filesOverride ?? walkRepoFiles(
    rootDir,
    ["src/api/src"],
    (rel) => isGuardedApiErrorFile(rel),
  )

  const uncoded4xxByFile: Record<string, number> = {}
  const observedUpperSet = new Set<string>()
  const violations: string[] = []
  const allowedLegacyUpper = new Set(ratchet.legacyUpperErrorCodes)

  const sortedLegacy = [...ratchet.legacyUpperErrorCodes].sort(compareCodePoint)
  if (ratchet.legacyUpperErrorCodes.some((c, idx) => c !== sortedLegacy[idx])) {
    violations.push("api-uncoded-4xx-ratchet.json legacyUpperErrorCodes must remain sorted lexicographically.")
  }

  for (const { file, source } of files) {
    const scan = scanApiErrorCodesInSource(file, source)
    uncoded4xxByFile[file] = scan.uncoded4xxCount
    for (const hit of scan.upperCodeHits) {
      observedUpperSet.add(hit.code)
      if (!FROZEN_EXTERNAL_AND_AUTH_UPPER_CODES.has(hit.code) && !allowedLegacyUpper.has(hit.code)) {
        violations.push(
          `${file}:${hit.line} introduces forbidden UPPER_SNAKE_CASE error code "${hit.code}"; `
          + "use canonical lower_snake_case with apiError(...).",
        )
      }
    }
  }

  for (const legacyCode of ratchet.legacyUpperErrorCodes) {
    if (!observedUpperSet.has(legacyCode)) {
      violations.push(
        `Stale legacyUpperErrorCodes entry "${legacyCode}" in api-uncoded-4xx-ratchet.json; remove it.`,
      )
    }
  }

  const ratchetKeys = Object.keys(ratchet.maxUncoded4xxByFile)
  const sortedRatchetKeys = [...ratchetKeys].sort(compareCodePoint)
  if (ratchetKeys.some((k, idx) => k !== sortedRatchetKeys[idx])) {
    violations.push("api-uncoded-4xx-ratchet.json maxUncoded4xxByFile keys must remain sorted lexicographically.")
  }

  for (const [file, allowed] of Object.entries(ratchet.maxUncoded4xxByFile)) {
    if (!Number.isInteger(allowed) || allowed <= 0) {
      violations.push(`Invalid uncoded-4xx ratchet cap for "${file}": expected integer > 0.`)
      continue
    }
    if (!(file in uncoded4xxByFile)) {
      violations.push(`Stale uncoded-4xx ratchet entry "${file}": file no longer exists in guarded scope.`)
      continue
    }
    const actual = uncoded4xxByFile[file]!
    if (actual === 0) {
      violations.push(`Stale uncoded-4xx ratchet entry "${file}": now 0; remove from api-uncoded-4xx-ratchet.json.`)
    } else if (actual > allowed) {
      violations.push(
        `Uncoded 4xx grew in "${file}": actual=${actual}, allowed=${allowed}. Use apiError(c, status, code, msg).`,
      )
    } else if (actual < allowed) {
      violations.push(
        `Uncoded 4xx cap for "${file}" can be tightened: actual=${actual}, allowed=${allowed}; lower it.`,
      )
    }
  }

  for (const [file, actual] of Object.entries(uncoded4xxByFile).sort(([a], [b]) => compareCodePoint(a, b))) {
    if (actual > 0 && !(file in ratchet.maxUncoded4xxByFile)) {
      violations.push(
        `Unratcheted file "${file}" has ${actual} uncoded 4xx response(s). Use apiError(c, status, code, msg).`,
      )
    }
  }

  return {
    scannedFileCount: files.length,
    uncoded4xxByFile,
    observedUpperCodes: [...observedUpperSet].sort(compareCodePoint),
    violations,
  }
}

export function loadApiUncoded4xxRatchet(rootDir: string): ApiUncoded4xxRatchet {
  const path = resolve(rootDir, "scripts/ci/fixtures/api-uncoded-4xx-ratchet.json")
  return JSON.parse(readFileSync(path, "utf8")) as ApiUncoded4xxRatchet
}
