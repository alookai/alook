import { BUSINESS_SCHEMA_VERSION } from "@alook/shared"
import type {
  ApiEnv,
  ApiHealthResponse,
  ApiPublicHealthProbe,
  ApiPublicHealthResponse,
  ApiReadinessFailureReason,
  ApiReadinessResponse,
} from "../types"
import { getAuth, type ApiBetterAuthEnv } from "./better-auth"
import { wsDoFetch } from "./ws-do-client"

const API_READINESS_CACHE_TTL_MS = 1_000
const API_READINESS_PROBE_TIMEOUT_MS = 3_000
const AUTH_HEALTH_PROBE_URL = "https://alook.ai/api/auth/ok"

type HealthyApiReadinessResponse = Extract<ApiReadinessResponse, { ok: true }>

type ApiPublicHealthEnv = ApiBetterAuthEnv
  & Pick<ApiEnv, "EMAIL_WORKER" | "QUEUE_WORKER">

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
const cachedHealthyProbes = new Map<ApiPublicHealthProbe, number>()

export function getApiHealthPayload(): ApiHealthResponse {
  return { status: "ok" }
}

export function resetApiReadinessCacheForTests(): void {
  cachedHealthyReadiness = null
  cachedHealthyProbes.clear()
}

async function withProbeTimeout(
  probe: (signal: AbortSignal) => Promise<boolean>,
): Promise<boolean> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const probePromise = Promise.resolve()
      .then(() => probe(controller.signal))
      .catch(() => false)
    const timeoutPromise = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        controller.abort()
        resolve(false)
      }, API_READINESS_PROBE_TIMEOUT_MS)
    })
    return await Promise.race([probePromise, timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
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

function probeD1Ready(env: Pick<ApiEnv, "DB">): Promise<boolean> {
  return withProbeTimeout(async () => {
    const db = env.DB.withSession?.("first-unconstrained") ?? env.DB
    const row = await db.prepare("SELECT 1 AS ok").first<{ ok: number }>()
    return row?.ok === 1
  })
}

function probeAuthReady(env: ApiBetterAuthEnv): Promise<boolean> {
  return withProbeTimeout(async (signal) => {
    const res = await getAuth(env).handler(
      new Request(AUTH_HEALTH_PROBE_URL, { method: "GET", signal }),
    )
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      return false
    }
    const raw = (await res.json()) as { ok?: unknown }
    return raw?.ok === true
  })
}

function probeServiceBindingHealth(binding: Fetcher | undefined): Promise<boolean> {
  if (!binding) return Promise.resolve(false)
  return withProbeTimeout(async (signal) => {
    const res = await binding.fetch("http://internal/health", { method: "GET", signal })
    await res.body?.cancel().catch(() => undefined)
    return res.ok
  })
}

async function probeMessagingReady(
  env: Pick<ApiEnv, "EMAIL_WORKER" | "QUEUE_WORKER">,
): Promise<boolean> {
  const [emailOk, queueOk] = await Promise.all([
    probeServiceBindingHealth(env.EMAIL_WORKER),
    probeServiceBindingHealth(env.QUEUE_WORKER),
  ])
  return emailOk && queueOk
}

const PUBLIC_HEALTH_PROBES: Readonly<
  Record<ApiPublicHealthProbe, (env: ApiPublicHealthEnv) => Promise<boolean>>
> = {
  core: (env) => probeD1Ready(env),
  realtime: async (env) => (await probeWsDoReady(env)).ok,
  auth: (env) => probeAuthReady(env),
  messaging: (env) => probeMessagingReady(env),
}

export async function getApiPublicProbe(
  env: ApiPublicHealthEnv,
  probe: ApiPublicHealthProbe,
  nowMs = Date.now(),
): Promise<{ status: 200 | 503; body: ApiPublicHealthResponse }> {
  const cachedUntil = cachedHealthyProbes.get(probe)
  if (cachedUntil !== undefined && nowMs < cachedUntil) {
    return { status: 200, body: { ok: true } }
  }

  const ok = await PUBLIC_HEALTH_PROBES[probe](env)
  if (ok) {
    cachedHealthyProbes.set(probe, nowMs + API_READINESS_CACHE_TTL_MS)
    return { status: 200, body: { ok: true } }
  }
  return { status: 503, body: { ok: false } }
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
