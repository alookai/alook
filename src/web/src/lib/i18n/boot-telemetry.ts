import type { LocaleBootRecord } from "./locale"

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
    target: "en" | "zh-cn"
    entrySource: LocaleBootRecord["source"]
    outcome: LocaleBootRecord["outcome"]
    errorCode?: LocaleBootRecord["errorCode"]
  }) => void,
): LocaleBootRecord | null {
  if (typeof window === "undefined" || bootTelemetryReported) return null
  const boot = (window as Window & LocaleBootWindow).__ALOOK_LOCALE_BOOT__
  if (!boot || (boot.locale !== "en" && boot.locale !== "zh-CN")) return null
  bootTelemetryReported = true
  const payload = {
    kind: "operation" as const,
    name: "i18n.boot_locale" as const,
    surface: "web_boot" as const,
    target: (boot.locale === "zh-CN" ? "zh-cn" : "en") as "en" | "zh-cn",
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
