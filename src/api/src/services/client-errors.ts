import {
  CLIENT_ERROR_KINDS,
  CLIENT_ERROR_MAX_BATCH_EVENTS,
  CLIENT_ERROR_MAX_BREADCRUMBS,
  CLIENT_ERROR_MAX_BREADCRUMB_LENGTH,
  CLIENT_ERROR_MAX_FRAME_LENGTH,
  CLIENT_ERROR_MAX_MESSAGE_LENGTH,
  CLIENT_ERROR_MAX_STACK_FRAMES,
  CLIENT_ERROR_PLATFORMS,
  normalizeClientErrorEvent,
  toClientErrorWaeDataPoint,
  type NormalizedClientErrorEvent,
} from "@alook/shared/client-errors"
import { z } from "zod"
import type { ApiEnv } from "../types"

const LOG_WINDOW_MS = 60_000
const LOG_SAMPLE_EVERY = 20
const MAX_LOG_BUCKETS = 128

const clientErrorStateSchema = z.strictObject({
  swState: z.string().max(24).optional(),
  online: z.boolean().optional(),
  visibilityState: z.string().max(16).optional(),
  recoveryAttempt: z.number().int().min(0).max(999).optional(),
  expectedSchemaVersion: z.number().int().min(0).max(999_999).optional(),
  availableBuildId: z.string().max(64).optional(),
  elapsedMs: z.number().int().min(0).max(86_400_000).optional(),
  stallStage: z.string().max(32).optional(),
})

const clientErrorEventSchema = z.strictObject({
  platform: z.enum(CLIENT_ERROR_PLATFORMS),
  kind: z.enum(CLIENT_ERROR_KINDS),
  appVersion: z.string().max(32).optional(),
  webBuildId: z.string().max(64).optional(),
  schemaVersion: z.number().int().min(0).max(999_999).optional(),
  surface: z.string().max(128).optional(),
  boundary: z.string().max(64).optional(),
  fingerprint: z.string().max(64).optional(),
  name: z.string().max(64).optional(),
  code: z.string().max(64).optional(),
  message: z.string().max(CLIENT_ERROR_MAX_MESSAGE_LENGTH * 2).optional(),
  stack: z.array(z.string().max(CLIENT_ERROR_MAX_FRAME_LENGTH * 2)).max(CLIENT_ERROR_MAX_STACK_FRAMES).optional(),
  breadcrumbs: z.array(z.string().max(CLIENT_ERROR_MAX_BREADCRUMB_LENGTH * 2)).max(CLIENT_ERROR_MAX_BREADCRUMBS).optional(),
  state: clientErrorStateSchema.optional(),
})

const clientErrorBatchSchema = z.strictObject({
  events: z.array(clientErrorEventSchema).min(1).max(CLIENT_ERROR_MAX_BATCH_EVENTS),
})

export type ApiClientErrorParseResult =
  | { ok: true; events: NormalizedClientErrorEvent[] }
  | { ok: false }

export interface ApiClientErrorIngestResult {
  written: number
  logged: number
}

interface LogSampleBucket {
  windowStart: number
  count: number
  suppressed: number
}

const logSampleBuckets = new Map<string, LogSampleBucket>()

export function parseApiClientErrorBatch(raw: unknown): ApiClientErrorParseResult {
  const parsed = clientErrorBatchSchema.safeParse(raw)
  if (!parsed.success) return { ok: false }
  return {
    ok: true,
    events: parsed.data.events.map((item) => normalizeClientErrorEvent(item)),
  }
}

function shouldEmitSampledLog(key: string, nowMs: number): { emit: boolean; suppressedCount: number } {
  const existing = logSampleBuckets.get(key)
  if (!existing || nowMs - existing.windowStart >= LOG_WINDOW_MS) {
    if (logSampleBuckets.size >= MAX_LOG_BUCKETS) {
      const oldest = logSampleBuckets.keys().next().value
      if (oldest !== undefined) logSampleBuckets.delete(oldest)
    }
    logSampleBuckets.set(key, { windowStart: nowMs, count: 1, suppressed: 0 })
    return { emit: true, suppressedCount: 0 }
  }
  existing.count += 1
  if ((existing.count - 1) % LOG_SAMPLE_EVERY === 0) {
    const suppressedCount = existing.suppressed
    existing.suppressed = 0
    return { emit: true, suppressedCount }
  }
  existing.suppressed += 1
  return { emit: false, suppressedCount: 0 }
}

export function ingestApiClientErrors(
  env: Pick<ApiEnv, "CLIENT_ERRORS"> | undefined,
  events: readonly NormalizedClientErrorEvent[],
  nowMs = Date.now(),
): ApiClientErrorIngestResult {
  let written = 0
  let logged = 0
  const dataset = env?.CLIENT_ERRORS

  for (const event of events) {
    try {
      if (dataset && typeof dataset.writeDataPoint === "function") {
        dataset.writeDataPoint(toClientErrorWaeDataPoint(event))
        written += 1
      }
    } catch {}

    const sampleKey = `${event.platform}:${event.appVersion}:${event.kind}:${event.fingerprint}`
    const sample = shouldEmitSampledLog(sampleKey, nowMs)
    if (sample.emit) {
      logged += 1
      console.warn(JSON.stringify({
        event: "client_error",
        platform: event.platform,
        appVersion: event.appVersion,
        webBuildId: event.webBuildId,
        schemaVersion: event.schemaVersion,
        surface: event.surface,
        kind: event.kind,
        boundary: event.boundary,
        fingerprint: event.fingerprint,
        name: event.name,
        code: event.code,
        message: event.message,
        stack: event.stack,
        breadcrumbs: event.breadcrumbs,
        ...(event.state ? { state: event.state } : {}),
        ...(sample.suppressedCount > 0 ? { suppressedCount: sample.suppressedCount } : {}),
      }))
    }
  }

  return { written, logged }
}

export function resetApiClientErrorLogSamplingForTests(): void {
  logSampleBuckets.clear()
}
