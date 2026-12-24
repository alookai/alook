import {
  recordWorkerAnalyticsEvent,
  writeNormalizedAnalyticsEvent as writeSharedNormalizedAnalyticsEvent,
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
  return writeSharedNormalizedAnalyticsEvent(env?.ANALYTICS, event)
}

export function recordAnalyticsEvent(
  env: Pick<ApiEnv, "ANALYTICS"> | undefined,
  event: AnalyticsEventInput | NormalizedAnalyticsEvent,
): boolean {
  return recordWorkerAnalyticsEvent(env?.ANALYTICS, event, SERVER_DEFAULTS)
}
