import {
  ANALYTICS_MAX_DURATION_MS, PUSH_E2E_DISPATCH_EVENT, clampE2eLatencyMs, recordWorkerAnalyticsEvent,
} from "@alook/shared/analytics"
import type { Database, queries } from "@alook/shared/db"
import { QUEUE_ANALYTICS_DEFAULTS } from "./analytics"
import type { PushProvider } from "./providers/diagnostics"

export function requiredEnv(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is not configured`)
  return value
}

export function getApnsConfig(env: Env) {
  return {
    teamId: requiredEnv(env.APNS_TEAM_ID, "APNS_TEAM_ID"),
    keyId: requiredEnv(env.APNS_KEY_ID, "APNS_KEY_ID"),
    privateKey: requiredEnv(env.APNS_PRIVATE_KEY, "APNS_PRIVATE_KEY"),
    topic: requiredEnv(env.APNS_TOPIC, "APNS_TOPIC"),
  }
}

export function getFcmTokenConfig(env: Env) {
  return {
    clientEmail: requiredEnv(env.FCM_CLIENT_EMAIL, "FCM_CLIENT_EMAIL"),
    privateKey: requiredEnv(env.FCM_PRIVATE_KEY, "FCM_PRIVATE_KEY"),
  }
}

export function getFcmProjectConfig(env: Env) {
  return { projectId: requiredEnv(env.FCM_PROJECT_ID, "FCM_PROJECT_ID") }
}

export function mergeExcludeInstallationId(prev?: string, next?: string): string | undefined {
  return prev !== undefined && prev === next ? prev : undefined
}

export function createCoalescedDeviceBatchContext<TTask extends { viewerUserId: string }, TResult>(
  db: Database,
  coalescedByKey: Map<string, TTask>,
  getKey: (task: TTask) => string,
  listDevicesForUsers: typeof queries.communityPushDevice.listActivePushDevicesForUsers,
) {
  const viewerIds = [...new Set([...coalescedByKey.values()].map((t) => t.viewerUserId))]
  let devicesPromise: ReturnType<typeof listDevicesForUsers> | null = null
  const inFlightByKey = new Map<string, Promise<TResult>>()
  const loadDevices = () => {
    if (!devicesPromise) {
      devicesPromise = viewerIds.length === 0
        ? Promise.resolve(new Map())
        : listDevicesForUsers(db, viewerIds)
    }
    return devicesPromise
  }
  return {
    resolveTask: (task: TTask) => coalescedByKey.get(getKey(task)) ?? task,
    getActiveDevices: async (viewerUserId: string) => (await loadDevices()).get(viewerUserId) ?? [],
    runOnce: (key: string, execute: () => Promise<TResult>): Promise<TResult> => {
      let pending = inFlightByKey.get(key)
      if (!pending) {
        pending = execute()
        inFlightByKey.set(key, pending)
      }
      return pending
    },
  }
}

export function createPushMetricRecorder(
  analytics: Env["ANALYTICS"],
  name: "push.deliver" | "push.dismiss" | "push.live_status",
  actorId: string,
  e2e?: { createdAt?: string; deferred?: boolean },
) {
  const record = (
    provider: PushProvider,
    platform: string,
    outcome: "ok" | "error",
    durationMs: number,
    errorCode?: string,
  ) => {
    recordWorkerAnalyticsEvent(
      analytics,
      {
        kind: "operation",
        name,
        actorId,
        surface: provider,
        target: platform,
        outcome,
        ...(errorCode ? { errorCode } : {}),
        durationMs,
      },
      QUEUE_ANALYTICS_DEFAULTS,
    )
    if (e2e) {
      recordWorkerAnalyticsEvent(analytics, {
        kind: "operation", name: PUSH_E2E_DISPATCH_EVENT, actorId, surface: provider,
        target: e2e.deferred ? "deferred" : "dispatch", outcome,
        ...(errorCode ? { errorCode } : {}),
        durationMs: clampE2eLatencyMs(e2e.createdAt, Date.now(), durationMs, ANALYTICS_MAX_DURATION_MS),
      }, QUEUE_ANALYTICS_DEFAULTS)
    }
  }
  return {
    recordOutcome: (provider: PushProvider, platform: string, deliveryOutcome: string, durationMs: number) =>
      record(
        provider,
        platform,
        deliveryOutcome === "sent" ? "ok" : "error",
        durationMs,
        deliveryOutcome !== "sent" ? deliveryOutcome.replace(/-/g, "_") : undefined,
      ),
    recordError: (provider: PushProvider, platform: string, durationMs: number, errorCode: string) =>
      record(provider, platform, "error", durationMs, errorCode),
  }
}

function fetchWsDoInternal(
  worker: NonNullable<Env["WS_DO_WORKER"]>,
  internalToken: string | undefined,
  method: "GET" | "POST",
  path: string,
  timeoutMs: number,
  body?: unknown,
): Promise<Response> {
  const token = internalToken?.trim()
  const signal = typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined
  const headers: Record<string, string> = {
    ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  }
  return worker.fetch(`http://internal${path}`, {
    method,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    ...(signal ? { signal } : {}),
  })
}

export function getWsDoInternal(
  worker: NonNullable<Env["WS_DO_WORKER"]>,
  internalToken: string | undefined,
  path: string,
  timeoutMs: number,
): Promise<Response> {
  return fetchWsDoInternal(worker, internalToken, "GET", path, timeoutMs)
}

export function postWsDoInternal(
  worker: NonNullable<Env["WS_DO_WORKER"]>,
  internalToken: string | undefined,
  path: string,
  body: unknown,
  timeoutMs: number,
): Promise<Response> {
  return fetchWsDoInternal(worker, internalToken, "POST", path, timeoutMs, body)
}
