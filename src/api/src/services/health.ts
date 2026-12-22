import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import type { ApiEnv, ApiHealthResponse, ApiReadinessFailureReason, ApiReadinessResponse } from "../types"
import { wsDoFetch } from "./ws-do-client"

const API_READINESS_CACHE_TTL_MS = 1_000
const API_READINESS_PROBE_TIMEOUT_MS = 3_000

type HealthyApiReadinessResponse = Extract<ApiReadinessResponse, { ok: true }>

type WsDoReadyProbeResult =
  | {
      ok: true
      wsVersionId: string | null
      wsSchemaVersion: number
    }
  | {
      ok: false
      reason: Exclude<ApiReadinessFailureReason, "d1_unhealthy">
      wsVersionId: string | null
      wsSchemaVersion: number | null
    }

let cachedHealthyReadiness: { expiresAt: number; payload: HealthyApiReadinessResponse } | null = null

export function getApiHealthPayload(): ApiHealthResponse {
  return { status: "ok" }
}

export function resetApiReadinessCacheForTests(): void {
  cachedHealthyReadiness = null
}

function normalizeVersionId(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null
}

async function probeWsDoReady(
  env: Pick<ApiEnv, "WS_DO_WORKER" | "DEV_WS_DO_URL" | "ALOOK_INTERNAL_TOKEN" | "NODE_ENV">,
): Promise<WsDoReadyProbeResult> {
  let res: Response
  try {
    res = await wsDoFetch(env, "/internal/ready", {
      method: "GET",
      signal: AbortSignal.timeout(API_READINESS_PROBE_TIMEOUT_MS),
    })
  } catch {
    return {
      ok: false,
      reason: "ws_do_unreachable",
      wsVersionId: null,
      wsSchemaVersion: null,
    }
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined)
    return {
      ok: false,
      reason: "ws_do_unhealthy",
      wsVersionId: null,
      wsSchemaVersion: null,
    }
  }

  let rawBody: unknown
  try {
    rawBody = await res.json()
  } catch {
    await res.body?.cancel().catch(() => undefined)
    return {
      ok: false,
      reason: "ws_do_unhealthy",
      wsVersionId: null,
      wsSchemaVersion: null,
    }
  }

  if (typeof rawBody !== "object" || rawBody === null || Array.isArray(rawBody)) {
    return {
      ok: false,
      reason: "ws_do_unhealthy",
      wsVersionId: null,
      wsSchemaVersion: null,
    }
  }

  const wsBody = rawBody as Record<string, unknown>
  const wsVersionId = normalizeVersionId(wsBody.versionId)
  const wsSchemaVersion =
    typeof wsBody.schemaVersion === "number"
    && Number.isSafeInteger(wsBody.schemaVersion)
    && wsBody.schemaVersion > 0
      ? wsBody.schemaVersion
      : null

  if (wsBody.ok !== true || wsSchemaVersion === null) {
    return {
      ok: false,
      reason: "ws_do_unhealthy",
      wsVersionId,
      wsSchemaVersion,
    }
  }

  if (wsSchemaVersion !== BUSINESS_SCHEMA_VERSION) {
    return {
      ok: false,
      reason: "schema_mismatch",
      wsVersionId,
      wsSchemaVersion,
    }
  }

  return {
    ok: true,
    wsVersionId,
    wsSchemaVersion,
  }
}

async function probeD1Ready(env: Pick<ApiEnv, "DB">): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const db = env.DB.withSession?.("first-unconstrained") ?? env.DB
    const queryPromise = Promise.resolve()
      .then(() => db.prepare("SELECT 1 AS ok").first<{ ok: number }>())
      .then((row) => row?.ok === 1)
      .catch(() => false)
    const timeoutPromise = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), API_READINESS_PROBE_TIMEOUT_MS)
    })
    return await Promise.race([queryPromise, timeoutPromise])
  } catch {
    return false
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function getApiReadiness(
  env: Pick<
    ApiEnv,
    "DB" | "WS_DO_WORKER" | "DEV_WS_DO_URL" | "ALOOK_INTERNAL_TOKEN" | "NODE_ENV" | "CF_VERSION_METADATA"
  >,
  nowMs = Date.now(),
): Promise<{ status: 200 | 503; body: ApiReadinessResponse }> {
  if (cachedHealthyReadiness && nowMs < cachedHealthyReadiness.expiresAt) {
    return { status: 200, body: cachedHealthyReadiness.payload }
  }

  const [wsProbe, d1Ok] = await Promise.all([probeWsDoReady(env), probeD1Ready(env)])
  const apiVersionId = normalizeVersionId(env.CF_VERSION_METADATA?.id)

  if (wsProbe.ok && d1Ok) {
    const payload: HealthyApiReadinessResponse = {
      ok: true,
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      apiVersionId,
      wsVersionId: wsProbe.wsVersionId,
      wsSchemaVersion: wsProbe.wsSchemaVersion,
      checks: { api: true, wsDo: true, d1: true },
    }
    cachedHealthyReadiness = {
      expiresAt: nowMs + API_READINESS_CACHE_TTL_MS,
      payload,
    }
    return { status: 200, body: payload }
  }

  const reason: ApiReadinessFailureReason = !wsProbe.ok ? wsProbe.reason : "d1_unhealthy"
  return {
    status: 503,
    body: {
      ok: false,
      reason,
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      apiVersionId,
      wsVersionId: wsProbe.wsVersionId,
      wsSchemaVersion: wsProbe.wsSchemaVersion,
      checks: { api: true, wsDo: wsProbe.ok, d1: d1Ok },
    },
  }
}
