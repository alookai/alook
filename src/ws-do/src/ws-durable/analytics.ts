import { assertNever } from "@alook/shared"
import {
  ANALYTICS_MAX_BATCH_EVENTS,
  ANALYTICS_PUBLIC_MAX_VALUE,
  isPrivacyOptOutExempt,
  parseAnalyticsEvent,
  recordWorkerAnalyticsEvent,
  writeNormalizedAnalyticsEvent,
  type AnalyticsEventDefaults,
  type AnalyticsEventInput,
  type AnalyticsPlatform,
} from "@alook/shared/analytics"
import wsDoPkg from "../../package.json"
import type { CommunityMachineIdentity, ConnectionState } from "./internal"

const WS_DO_DEFAULTS: AnalyticsEventDefaults = {
  clientType: "api",
  platform: "server",
  appVersion: wsDoPkg.version,
}

export function recordWsDoAnalyticsEvent(
  env: Partial<Pick<Env, "ANALYTICS">> | undefined,
  event: AnalyticsEventInput,
  defaults: AnalyticsEventDefaults = WS_DO_DEFAULTS,
): boolean {
  return recordWorkerAnalyticsEvent(env?.ANALYTICS, event, defaults)
}

export function readMachineSocketAnalyticsDefaults(
  ws: WebSocket | undefined,
  identity: CommunityMachineIdentity,
): AnalyticsEventDefaults & { actorId: string; clientType: "daemon"; platform: AnalyticsPlatform } {
  let platform: AnalyticsPlatform = "server"
  let appVersion: string | undefined
  try {
    const state = ws?.deserializeAttachment?.() as ConnectionState | null | undefined
    if (state?.type === "community-machine") {
      if (state.platform) platform = state.platform
      if (state.daemonVersion) appVersion = state.daemonVersion
    }
  } catch {}
  return {
    actorId: identity.userId,
    clientType: "daemon",
    platform,
    ...(appVersion ? { appVersion } : {}),
  }
}

export function flushDaemonAnalyticsEvents(
  env: Partial<Pick<Env, "ANALYTICS">> | undefined,
  rawEvents: unknown,
  defaults: AnalyticsEventDefaults & { actorId: string; clientType: "daemon"; platform: AnalyticsPlatform },
): number {
  if (!Array.isArray(rawEvents) || rawEvents.length === 0) return 0
  const dataset = env?.ANALYTICS
  if (!dataset || typeof dataset.writeDataPoint !== "function") return 0
  const count = Math.min(rawEvents.length, ANALYTICS_MAX_BATCH_EVENTS)
  let written = 0
  for (let i = 0; i < count; i += 1) {
    const item = rawEvents[i]
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const normalized = parseAnalyticsEvent(
      {
        ...(item as Record<string, unknown>),
        actorId: defaults.actorId,
        clientType: "daemon",
        platform: defaults.platform,
      },
      defaults,
    )
    if (
      !normalized
      || !isPrivacyOptOutExempt(normalized.kind)
      || !Number.isInteger(normalized.value)
      || normalized.value > ANALYTICS_PUBLIC_MAX_VALUE
    ) continue
    if (writeNormalizedAnalyticsEvent(dataset, normalized)) written += 1
  }
  return written
}

export function recordWsAuthAnalytics(
  env: Partial<Pick<Env, "ANALYTICS">> | undefined,
  outcome: "ok" | "error",
  opts?: { actorId?: string; target?: string; errorCode?: string; durationMs?: number },
): boolean {
  return recordWsDoAnalyticsEvent(env, {
    kind: "operation",
    name: "ws.auth",
    surface: "ws_user",
    outcome,
    ...opts,
  })
}
function toWorkTurnOutcome(status: "completed" | "failed" | "interrupted"): "ok" | "cancelled" | "error" {
  switch (status) {
    case "completed":
      return "ok"
    case "interrupted":
      return "cancelled"
    case "failed":
      return "error"
    default:
      return assertNever(status, "work.turn.status")
  }
}

export function recordWorkTurnAnalytics(
  env: Partial<Pick<Env, "ANALYTICS">> | undefined,
  ws: WebSocket | undefined,
  identity: CommunityMachineIdentity,
  frame: { status: "completed" | "failed" | "interrupted"; localOrigin?: unknown; durationMs?: number },
): boolean {
  return recordWsDoAnalyticsEvent(
    env,
    {
      kind: "operation",
      name: "work.turn",
      surface: frame.localOrigin ? "local_bridge" : "cloud_ws",
      target: frame.status,
      outcome: toWorkTurnOutcome(frame.status),
      durationMs: frame.durationMs ?? 0,
    },
    readMachineSocketAnalyticsDefaults(ws, identity),
  )
}
