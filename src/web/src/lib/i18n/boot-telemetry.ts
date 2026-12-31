import {
  isSupportedLocale,
  toAnalyticsLocaleSlug,
  type AnalyticsLocaleSlug,
  type LocaleBootRecord,
} from "./locale"

interface LocaleBootWindow {
  __ALOOK_LOCALE_BOOT__?: LocaleBootRecord
  __ALOOK_LOCALE_DICT_READY__?: Promise<void>
  __ALOOK_LOCALE_DICT_FAILED__?: number | boolean
}

type LocaleBootTrackEvent = (event: {
  kind: "operation"
  name: "i18n.boot_locale"
  surface: "web_boot"
  target: Exclude<AnalyticsLocaleSlug, "auto">
  entrySource: LocaleBootRecord["source"]
  outcome: LocaleBootRecord["outcome"]
  errorCode?: LocaleBootRecord["errorCode"]
}) => void

let bootTelemetryReported = false
let bootTelemetryGeneration = 0

export function resetLocaleBootTelemetryForTests(): void {
  bootTelemetryReported = false
  bootTelemetryGeneration += 1
}

function emitBootTelemetry(
  win: Window & LocaleBootWindow,
  fallback: LocaleBootRecord,
  trackEvent?: LocaleBootTrackEvent,
): void {
  const current = win.__ALOOK_LOCALE_BOOT__
  const resolved = current && isSupportedLocale(current.locale) ? current : fallback
  const dictFailed = Boolean(win.__ALOOK_LOCALE_DICT_FAILED__)
  const outcome: LocaleBootRecord["outcome"] = dictFailed ? "error" : resolved.outcome
  const errorCode = resolved.errorCode ?? (dictFailed ? "dict_load_failed" : undefined)
  const target = toAnalyticsLocaleSlug(resolved.locale) as Exclude<AnalyticsLocaleSlug, "auto">
  const payload = {
    kind: "operation" as const,
    name: "i18n.boot_locale" as const,
    surface: "web_boot" as const,
    target,
    entrySource: resolved.source,
    outcome,
    ...(errorCode ? { errorCode } : {}),
  }
  if (trackEvent) {
    trackEvent(payload)
  } else {
    void import("@/lib/analytics-foundation")
      .then(({ trackAnalyticsEvent }) => {
        trackAnalyticsEvent(payload)
      })
      .catch(() => {})
  }
}

export function reportLocaleBootTelemetry(
  trackEvent?: LocaleBootTrackEvent,
): LocaleBootRecord | null {
  if (typeof window === "undefined" || bootTelemetryReported) return null
  const win = window as Window & LocaleBootWindow
  const boot = win.__ALOOK_LOCALE_BOOT__
  if (!boot || !isSupportedLocale(boot.locale)) return null
  bootTelemetryReported = true
  const pendingDict = win.__ALOOK_LOCALE_DICT_READY__
  if (pendingDict && typeof pendingDict.then === "function") {
    const generation = bootTelemetryGeneration
    void pendingDict.finally(() => {
      if (generation !== bootTelemetryGeneration) return
      emitBootTelemetry(win, boot, trackEvent)
    })
    return boot
  }
  emitBootTelemetry(win, boot, trackEvent)
  return boot
}
