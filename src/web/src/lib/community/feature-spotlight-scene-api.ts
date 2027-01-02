import { validateSpotlightSceneBundle } from "@alook/shared/spotlight-scene-bundle"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { isAbortError } from "@/lib/errors"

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
