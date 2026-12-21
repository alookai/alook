import {
  parseAnalyticsEvent,
  toAnalyticsEngineDataPoint,
  type AnalyticsEventInput,
  type NormalizedAnalyticsEvent,
} from "@alook/shared/analytics"
import apiPkg from "../../package.json"
import type { ApiEnv } from "../types"

const SERVER_DEFAULTS = {
  clientType: "api" as const,
  platform: "server" as const,
  appVersion: apiPkg.version,
}

export function writeNormalizedAnalyticsEvent(
  env: Pick<ApiEnv, "ANALYTICS"> | undefined,
  event: NormalizedAnalyticsEvent,
): boolean {
  try {
    const dataset = env?.ANALYTICS
    if (!dataset || typeof dataset.writeDataPoint !== "function") return false
    dataset.writeDataPoint(toAnalyticsEngineDataPoint(event))
    return true
  } catch {
    return false
  }
}

export function recordAnalyticsEvent(
  env: Pick<ApiEnv, "ANALYTICS"> | undefined,
  event: AnalyticsEventInput | NormalizedAnalyticsEvent,
): boolean {
  try {
    const normalized = parseAnalyticsEvent(event, SERVER_DEFAULTS)
    if (!normalized) return false
    return writeNormalizedAnalyticsEvent(env, normalized)
  } catch {
    return false
  }
}
