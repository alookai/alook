import {
  FEATURE_SPOTLIGHT_ID_RE,
  FEATURE_SPOTLIGHT_VERSION_RE,
  isFeatureSpotlightStatus,
  isIsoTimestampString,
  validateFeatureSpotlightPayload,
  validateSpotlightSceneBundle,
  type FeatureSpotlightCatalogEntry,
  type FeatureSpotlightDismissAction,
} from "@alook/shared/feature-spotlight"
import { webInternalTransport } from "@/lib/alook-sdk"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { isAbortError } from "@/lib/errors"

export const PUBLIC_FEATURE_SPOTLIGHTS_ENDPOINT = "/api/public/spotlights"
export const FEATURE_SPOTLIGHT_CATALOG_QUERY_KEY = ["community", "spotlights", "catalog"] as const

export function featureSpotlightStateQueryKey(accountId: string) {
  return ["community", "spotlights", "state", accountId] as const
}

export interface FeatureSpotlightCatalogResponse {
  readonly schemaVersion: 1
  readonly activeSpotlights: readonly FeatureSpotlightCatalogEntry[]
  readonly latestSpotlight: FeatureSpotlightCatalogEntry | null
}

export interface FeatureSpotlightUserState {
  readonly dismissedIds: readonly string[]
  readonly accountCreatedAt: string | null
  readonly hasSentMessage: boolean
}

export interface FeatureSpotlightDismissResult {
  readonly spotlightId: string
  readonly action: FeatureSpotlightDismissAction
  readonly dismissedAt: string
}

const EMPTY_CATALOG: FeatureSpotlightCatalogResponse = {
  schemaVersion: 1,
  activeSpotlights: [],
  latestSpotlight: null,
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function parseCatalogEntry(raw: unknown): FeatureSpotlightCatalogEntry | null {
  if (!isPlainRecord(raw)) return null
  const {
    id, releaseVersion, status, priority, schemaVersion,
    publishedAt, expiresAt, version, updatedAt, payload,
  } = raw
  if (typeof id !== "string" || !FEATURE_SPOTLIGHT_ID_RE.test(id)) return null
  if (typeof releaseVersion !== "string" || !FEATURE_SPOTLIGHT_VERSION_RE.test(releaseVersion)) return null
  if (!isFeatureSpotlightStatus(status) || status !== "active") return null
  if (typeof priority !== "number" || !Number.isInteger(priority)) return null
  if (schemaVersion !== 1) return null
  if (!isIsoTimestampString(publishedAt) || !isIsoTimestampString(expiresAt)) return null
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return null
  if (!isIsoTimestampString(updatedAt)) return null
  const parsedPayload = validateFeatureSpotlightPayload(payload, id)
  if (!parsedPayload.success) return null
  return {
    id,
    releaseVersion,
    status,
    priority,
    schemaVersion: 1,
    publishedAt,
    expiresAt,
    version,
    updatedAt,
    payload: parsedPayload.data,
  }
}

export function parseFeatureSpotlightCatalogResponse(
  raw: unknown,
): FeatureSpotlightCatalogResponse {
  if (!isPlainRecord(raw) || raw.schemaVersion !== 1) return EMPTY_CATALOG
  const activeSpotlights: FeatureSpotlightCatalogEntry[] = []
  if (Array.isArray(raw.activeSpotlights)) {
    for (const item of raw.activeSpotlights) {
      const parsed = parseCatalogEntry(item)
      if (parsed) activeSpotlights.push(parsed)
    }
  }
  const latestSpotlight = raw.latestSpotlight === null || raw.latestSpotlight === undefined
    ? null
    : parseCatalogEntry(raw.latestSpotlight)
  return { schemaVersion: 1, activeSpotlights, latestSpotlight }
}

export function parseFeatureSpotlightUserState(raw: unknown): FeatureSpotlightUserState {
  if (!isPlainRecord(raw)) {
    return { dismissedIds: [], accountCreatedAt: null, hasSentMessage: false }
  }
  const dismissedIds = Array.isArray(raw.dismissedIds)
    ? raw.dismissedIds.filter((id): id is string => typeof id === "string" && FEATURE_SPOTLIGHT_ID_RE.test(id))
    : []
  const accountCreatedAt = typeof raw.accountCreatedAt === "string" && isIsoTimestampString(raw.accountCreatedAt)
    ? raw.accountCreatedAt
    : null
  const hasSentMessage = raw.hasSentMessage === true
  return { dismissedIds, accountCreatedAt, hasSentMessage }
}

export async function fetchFeatureSpotlightCatalog(
  signal?: AbortSignal,
): Promise<FeatureSpotlightCatalogResponse> {
  if (signal?.aborted) return EMPTY_CATALOG
  try {
    const response = await fetch(PUBLIC_FEATURE_SPOTLIGHTS_ENDPOINT, {
      method: "GET",
      headers: { Accept: "application/json" },
      ...(signal ? { signal } : {}),
    })
    if (!response.ok) return EMPTY_CATALOG
    const body = (await response.json()) as unknown
    return parseFeatureSpotlightCatalogResponse(body)
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) return EMPTY_CATALOG
    throw error
  }
}

export async function fetchFeatureSpotlightUserState(
  signal?: AbortSignal,
): Promise<FeatureSpotlightUserState> {
  const body = await webInternalTransport.getFeatureSpotlightState<unknown>(
    signal ? { signal } : undefined,
  )
  return parseFeatureSpotlightUserState(body)
}

export async function postFeatureSpotlightDismiss(
  spotlightId: string,
  action: FeatureSpotlightDismissAction,
): Promise<FeatureSpotlightDismissResult> {
  return webInternalTransport.dismissFeatureSpotlight<FeatureSpotlightDismissResult>(
    spotlightId,
    { action },
  )
}

type SpotlightSceneLoadErrorCode =
  | "http_404"
  | "http_5xx"
  | "http_error"
  | "invalid_scene_bundle"
  | "network_error"

function recordSpotlightSceneLoad(
  startedAt: number,
  errorCode?: SpotlightSceneLoadErrorCode,
): void {
  trackAnalyticsEvent({
    kind: "operation",
    name: "spotlight.scene_load",
    surface: "spotlight",
    target: "scene_bundle",
    outcome: errorCode ? "error" : "ok",
    ...(errorCode ? { errorCode } : {}),
    durationMs: Math.max(0, Date.now() - startedAt),
  })
}

export async function fetchSpotlightSceneBundle(
  url: string,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!url || signal?.aborted) return null
  const startedAt = Date.now()
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "text/plain" },
      ...(signal ? { signal } : {}),
    })
    if (!response.ok) {
      const errorCode: SpotlightSceneLoadErrorCode = response.status === 404
        ? "http_404"
        : response.status >= 500
          ? "http_5xx"
          : "http_error"
      recordSpotlightSceneLoad(startedAt, errorCode)
      return null
    }
    const text = await response.text()
    const checked = validateSpotlightSceneBundle(text)
    if (!checked.ok) {
      recordSpotlightSceneLoad(startedAt, "invalid_scene_bundle")
      return null
    }
    recordSpotlightSceneLoad(startedAt)
    return checked.html
  } catch (error) {
    if (!signal?.aborted && !isAbortError(error)) {
      recordSpotlightSceneLoad(startedAt, "network_error")
    }
    return null
  }
}
