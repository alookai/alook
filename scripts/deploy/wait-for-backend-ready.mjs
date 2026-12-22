#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

export const DEFAULT_PROD_READY_URL = "https://alook.ai/api/health/ready"
export const DEFAULT_STAGING_READY_URL = "https://staging.alook.ai/api/health/ready"
export const DEFAULT_TIMEOUT_MS = 300_000
export const DEFAULT_INTERVAL_MS = 3_000
export const DEFAULT_SETTLE_DELAY_MS = 3_000
export const DEFAULT_REQUEST_TIMEOUT_MS = 5_000
export const DEFAULT_CONSECUTIVE_PASSES = 2

const DEFAULT_SCHEMA_FILE = resolve(import.meta.dirname, "../../src/shared/src/business-schema-version.ts")
const BUSINESS_SCHEMA_LINE_RE = /BUSINESS_SCHEMA_VERSION\s*=\s*(\d+)/

export function readDefaultExpectedSchema(schemaFilePath = DEFAULT_SCHEMA_FILE) {
  let content
  try {
    content = readFileSync(schemaFilePath, "utf8")
  } catch (error) {
    throw new Error(`Failed to read business schema version file (${schemaFilePath}): ${String(error)}`, { cause: error })
  }
  const match = BUSINESS_SCHEMA_LINE_RE.exec(content)
  if (!match) {
    throw new Error(`Could not find BUSINESS_SCHEMA_VERSION in ${schemaFilePath}`)
  }
  const parsed = Number(match[1])
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid BUSINESS_SCHEMA_VERSION value in ${schemaFilePath}: ${match[1]}`)
  }
  return parsed
}

export function validateTargetUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(rawUrl)
  } catch (error) {
    throw new Error(`Invalid backend readiness URL: ${rawUrl}`, { cause: error })
  }
  const isHttps = parsed.protocol === "https:" && parsed.hostname.length > 0
  const isLocalHttp =
    parsed.protocol === "http:"
    && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  if (!isHttps && !isLocalHttp) {
    throw new Error(
      `Disallowed backend readiness URL "${rawUrl}": expected https:// or http://localhost / http://127.0.0.1`,
    )
  }
  return parsed.toString()
}

export function resolveTargetUrl({ url, env, processEnv = process.env } = {}) {
  const explicitUrl = (url ?? processEnv.ALOOK_BACKEND_READY_URL ?? "").trim()
  if (explicitUrl.length > 0) {
    return validateTargetUrl(explicitUrl)
  }

  const explicitEnv = (env ?? processEnv.ALOOK_DEPLOY_ENV ?? "").trim().toLowerCase()
  if (explicitEnv.length > 0) {
    if (explicitEnv === "staging") return DEFAULT_STAGING_READY_URL
    if (explicitEnv === "production") return DEFAULT_PROD_READY_URL
    throw new Error(`Unsupported deploy environment "${explicitEnv}": expected "staging" or "production"`)
  }

  const ciBranch = (processEnv.WORKERS_CI_BRANCH ?? processEnv.CF_PAGES_BRANCH ?? "").trim()
  if (ciBranch.length > 0) {
    if (ciBranch === "staging") return DEFAULT_STAGING_READY_URL
    if (ciBranch === "main") return DEFAULT_PROD_READY_URL
    throw new Error(
      `Unsupported CI branch "${ciBranch}" for backend readiness gate: expected "main" or "staging" (or pass --url / --env explicitly)`,
    )
  }

  return DEFAULT_PROD_READY_URL
}

function parsePositiveInt(rawValue, flagName) {
  const trimmed = String(rawValue ?? "").trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid positive integer for ${flagName}: ${rawValue}`)
  }
  const value = Number(trimmed)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid positive integer for ${flagName}: ${rawValue}`)
  }
  return value
}

export function parseCliArgs(argv, processEnv = process.env, schemaFilePath = DEFAULT_SCHEMA_FILE) {
  let url
  let env
  let expectedSchemaRaw
  let timeoutMsRaw = processEnv.ALOOK_BACKEND_READY_TIMEOUT_MS
  let intervalMsRaw = processEnv.ALOOK_BACKEND_READY_INTERVAL_MS
  let settleDelayMsRaw = processEnv.ALOOK_BACKEND_READY_SETTLE_DELAY_MS
  let requestTimeoutMsRaw = processEnv.ALOOK_BACKEND_READY_REQUEST_TIMEOUT_MS
  let consecutiveRaw = processEnv.ALOOK_BACKEND_READY_CONSECUTIVE

  const readFlagValue = (index, flag) => {
    const next = argv[index + 1]
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`)
    }
    return next
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === "--url") {
      url = readFlagValue(i, arg)
      i += 1
    } else if (arg === "--env") {
      env = readFlagValue(i, arg)
      i += 1
    } else if (arg === "--expected-schema") {
      expectedSchemaRaw = readFlagValue(i, arg)
      i += 1
    } else if (arg === "--timeout-ms") {
      timeoutMsRaw = readFlagValue(i, arg)
      i += 1
    } else if (arg === "--interval-ms") {
      intervalMsRaw = readFlagValue(i, arg)
      i += 1
    } else if (arg === "--settle-delay-ms") {
      settleDelayMsRaw = readFlagValue(i, arg)
      i += 1
    } else if (arg === "--request-timeout-ms") {
      requestTimeoutMsRaw = readFlagValue(i, arg)
      i += 1
    } else if (arg === "--consecutive") {
      consecutiveRaw = readFlagValue(i, arg)
      i += 1
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  const targetUrl = resolveTargetUrl({ url, env, processEnv })
  const expectedSchema =
    expectedSchemaRaw !== undefined
      ? parsePositiveInt(expectedSchemaRaw, "--expected-schema")
      : readDefaultExpectedSchema(schemaFilePath)
  const timeoutMs =
    timeoutMsRaw !== undefined && String(timeoutMsRaw).trim() !== ""
      ? parsePositiveInt(timeoutMsRaw, "--timeout-ms")
      : DEFAULT_TIMEOUT_MS
  const intervalMs =
    intervalMsRaw !== undefined && String(intervalMsRaw).trim() !== ""
      ? parsePositiveInt(intervalMsRaw, "--interval-ms")
      : DEFAULT_INTERVAL_MS
  const settleDelayMs =
    settleDelayMsRaw !== undefined && String(settleDelayMsRaw).trim() !== ""
      ? parsePositiveInt(settleDelayMsRaw, "--settle-delay-ms")
      : DEFAULT_SETTLE_DELAY_MS
  const requestTimeoutMs =
    requestTimeoutMsRaw !== undefined && String(requestTimeoutMsRaw).trim() !== ""
      ? parsePositiveInt(requestTimeoutMsRaw, "--request-timeout-ms")
      : DEFAULT_REQUEST_TIMEOUT_MS
  const consecutive =
    consecutiveRaw !== undefined && String(consecutiveRaw).trim() !== ""
      ? parsePositiveInt(consecutiveRaw, "--consecutive")
      : DEFAULT_CONSECUTIVE_PASSES

  return {
    url: targetUrl,
    expectedSchema,
    timeoutMs,
    intervalMs,
    settleDelayMs,
    requestTimeoutMs,
    consecutive,
  }
}

export function evaluateReadinessResponse({ status, body, expectedSchema }) {
  if (status !== 200) {
    const reason =
      typeof body === "object" && body !== null && typeof body.reason === "string"
        ? ` (${body.reason})`
        : ""
    return { ready: false, reason: `HTTP ${status}${reason}` }
  }

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ready: false, reason: "invalid JSON response object" }
  }

  if (body.ok !== true) {
    return { ready: false, reason: `body.ok is ${String(body.ok)}` }
  }

  if (typeof body.schemaVersion !== "number" || !Number.isSafeInteger(body.schemaVersion) || body.schemaVersion <= 0) {
    return { ready: false, reason: `invalid schemaVersion (${String(body.schemaVersion)})` }
  }

  if (body.schemaVersion < expectedSchema) {
    return {
      ready: false,
      reason: `schemaVersion ${body.schemaVersion} < expected ${expectedSchema}`,
    }
  }

  if (body.wsSchemaVersion !== body.schemaVersion) {
    return {
      ready: false,
      reason: `wsSchemaVersion ${String(body.wsSchemaVersion)} !== schemaVersion ${body.schemaVersion}`,
    }
  }

  const checks = body.checks
  if (
    typeof checks !== "object"
    || checks === null
    || checks.api !== true
    || checks.wsDo !== true
    || checks.d1 !== true
  ) {
    return { ready: false, reason: "readiness checks not all true" }
  }

  return { ready: true, reason: "ok" }
}

function defaultSleep(ms) {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms)
  })
}

export async function waitForBackendReady({
  url,
  expectedSchema,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
  settleDelayMs = DEFAULT_SETTLE_DELAY_MS,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  consecutive = DEFAULT_CONSECUTIVE_PASSES,
  fetchImpl = globalThis.fetch,
  sleepImpl = defaultSleep,
  nowImpl = () => Date.now(),
  log = (message) => console.log(message),
}) {
  const validatedUrl = validateTargetUrl(url)
  const startTime = nowImpl()
  const deadline = startTime + timeoutMs
  let attempts = 0
  let consecutivePasses = 0
  let lastDiagnostic = "no probes completed"

  while (true) {
    attempts += 1
    let evaluation
    let parsedBody = null
    try {
      const response = await fetchImpl(validatedUrl, {
        method: "GET",
        headers: {
          Accept: "application/json",
          "Cache-Control": "no-cache",
        },
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
      const rawText = await response.text()
      if (rawText.length > 0) {
        try {
          parsedBody = JSON.parse(rawText)
        } catch {
          parsedBody = null
        }
      }
      evaluation = evaluateReadinessResponse({
        status: response.status,
        body: parsedBody,
        expectedSchema,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      evaluation = { ready: false, reason: `network error: ${message}` }
    }

    if (evaluation.ready) {
      consecutivePasses += 1
      log(
        `[wait-for-backend-ready] probe ${attempts} passed (${consecutivePasses}/${consecutive}) `
        + `url=${validatedUrl} schema=${parsedBody.schemaVersion} `
        + `apiVersion=${parsedBody.apiVersionId ?? "null"} wsVersion=${parsedBody.wsVersionId ?? "null"}`,
      )
      if (consecutivePasses >= consecutive) {
        return {
          ok: true,
          url: validatedUrl,
          expectedSchema,
          attempts,
          consecutivePasses,
          lastBody: parsedBody,
        }
      }
      const remaining = deadline - nowImpl()
      if (remaining <= 0) {
        lastDiagnostic = `timed out after ${consecutivePasses}/${consecutive} consecutive healthy probes`
        break
      }
      await sleepImpl(Math.min(settleDelayMs, remaining))
      continue
    }

    consecutivePasses = 0
    lastDiagnostic = evaluation.reason
    const remaining = deadline - nowImpl()
    if (remaining <= 0) {
      break
    }
    const waitMs = Math.min(intervalMs, remaining)
    log(
      `[wait-for-backend-ready] probe ${attempts} not ready (${lastDiagnostic}); `
      + `retrying in ${waitMs}ms`,
    )
    await sleepImpl(waitMs)
  }

  throw new Error(
    `Backend readiness gate timed out after ${timeoutMs}ms (${attempts} probes) for ${validatedUrl} `
    + `(expectedSchema >= ${expectedSchema}): ${lastDiagnostic}`,
  )
}

export async function main(argv = process.argv.slice(2), processEnv = process.env, deps = {}) {
  const config = parseCliArgs(argv, processEnv, deps.schemaFilePath)
  return await waitForBackendReady({
    ...config,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.sleepImpl ? { sleepImpl: deps.sleepImpl } : {}),
    ...(deps.nowImpl ? { nowImpl: deps.nowImpl } : {}),
    ...(deps.log ? { log: deps.log } : {}),
  })
}

export async function runIfMain(
  moduleUrl = import.meta.url,
  entryPath = process.argv[1],
  argv = process.argv.slice(2),
  runtime = { stderr: process.stderr, exitCode: 0, processEnv: process.env },
) {
  if (!entryPath) return false
  let resolvedEntryUrl
  try {
    resolvedEntryUrl = pathToFileURL(realpathSync(entryPath)).href
  } catch {
    resolvedEntryUrl = pathToFileURL(resolve(entryPath)).href
  }
  if (resolvedEntryUrl !== moduleUrl) return false

  try {
    await main(argv, runtime.processEnv ?? process.env)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    runtime.stderr.write(`[wait-for-backend-ready] ${message}\n`)
    runtime.exitCode = 1
    if (runtime === process) {
      process.exitCode = 1
    }
  }
  return true
}

const isDirectEntry = Boolean(process.argv[1]) && (() => {
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
  } catch {
    return false
  }
})()

if (isDirectEntry) {
  await runIfMain(import.meta.url, process.argv[1], process.argv.slice(2), process)
}
