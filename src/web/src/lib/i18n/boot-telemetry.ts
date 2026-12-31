import {
  isSupportedLocale,
  toAnalyticsLocaleSlug,
  type AnalyticsLocaleSlug,
  type LocaleBootRecord,
} from "./locale"

interface LocaleBootWindow {
  __ALOOK_LOCALE_BOOT__?: LocaleBootRecord
}

let bootTelemetryReported = false

export function resetLocaleBootTelemetryForTests(): void {
  bootTelemetryReported = false
}

export function reportLocaleBootTelemetry(
  trackEvent?: (event: {
    kind: "operation"
    name: "i18n.boot_locale"
    surface: "web_boot"
    target: Exclude<AnalyticsLocaleSlug, "auto">
    entrySource: LocaleBootRecord["source"]
    outcome: LocaleBootRecord["outcome"]
    errorCode?: LocaleBootRecord["errorCode"]
  }) => void,
): LocaleBootRecord | null {
  if (typeof window === "undefined" || bootTelemetryReported) return null
  const boot = (window as Window & LocaleBootWindow).__ALOOK_LOCALE_BOOT__
  if (!boot || !isSupportedLocale(boot.locale)) return null
  bootTelemetryReported = true
  const target = toAnalyticsLocaleSlug(boot.locale) as Exclude<AnalyticsLocaleSlug, "auto">
  const payload = {
    kind: "operation" as const,
    name: "i18n.boot_locale" as const,
    surface: "web_boot" as const,
    target,
    entrySource: boot.source,
    outcome: boot.outcome,
    ...(boot.errorCode ? { errorCode: boot.errorCode } : {}),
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
  return boot
}
