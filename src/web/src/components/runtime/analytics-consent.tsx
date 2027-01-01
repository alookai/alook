"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { GoogleTagManager } from "@next/third-parties/google"
import { isMobile, isTauri } from "@alook/shared/mode"
import { usePathname } from "next/navigation"
import { community_settings_saving } from "#paraglide/messages/community_settings_saving"
import { legal_analytics_ahrefs_title } from "#paraglide/messages/legal_analytics_ahrefs_title"
import { legal_analytics_allow } from "#paraglide/messages/legal_analytics_allow"
import { legal_analytics_eyebrow } from "#paraglide/messages/legal_analytics_eyebrow"
import { legal_analytics_google_ads_note } from "#paraglide/messages/legal_analytics_google_ads_note"
import { legal_analytics_heading } from "#paraglide/messages/legal_analytics_heading"
import { legal_analytics_only_necessary } from "#paraglide/messages/legal_analytics_only_necessary"
import { legal_analytics_reading_choice } from "#paraglide/messages/legal_analytics_reading_choice"
import { legal_analytics_save_error } from "#paraglide/messages/legal_analytics_save_error"
import { legal_analytics_status_allowed } from "#paraglide/messages/legal_analytics_status_allowed"
import { legal_analytics_status_default } from "#paraglide/messages/legal_analytics_status_default"
import { legal_analytics_status_off } from "#paraglide/messages/legal_analytics_status_off"
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react"
import {
  ANALYTICS_CONSENT_CHANGE_EVENT,
  ANALYTICS_CONSENT_COOKIE,
  GOOGLE_ADS_SIGNUP_FRAME_ID,
  announceAnalyticsConsent,
  applyGoogleConsent,
  clearLandingAttribution,
  isEmbeddedAnalyticsContext,
  isPublicAnalyticsPath,
  isTrackablePublicPath,
  persistAnalyticsConsent,
  publicAnalyticsReferrer,
  googleCommand,
  readAnalyticsConsent,
  startGoogleAds,
  type AnalyticsConsentDecision,
} from "@/lib/analytics-consent"
import { Button } from "@/components/ui/button"
import { useAfterWindowLoad } from "@/hooks/use-after-window-load"
import technostalgia from "@/components/brand/technostalgia"
import { GeneratedAvatar } from "@/components/avatar/generated-avatar"
import { publicTid } from "@/lib/public-testids"

import { ANALYTICS_ORIGIN } from "@/lib/product-analytics-contract"

const GTM_ID = "GTM-56VHCCQZ"
const GA_DISABLE = "ga-disable-G-STBCL8F4ZY"

const reloadingDocuments = new WeakSet<object>()

function reloadAnalyticsDocument() {
  if (reloadingDocuments.has(window)) return
  reloadingDocuments.add(window)
  window.location.reload()
}

const embedListeners = new Set<() => void>()
let restoreHistoryPatch: (() => void) | null = null
let notifyScheduled = false

function notifyEmbedListeners() {
  for (const listener of embedListeners) listener()
}

function scheduleEmbedNotify(): void {
  if (notifyScheduled) return
  notifyScheduled = true
  queueMicrotask(() => {
    notifyScheduled = false
    notifyEmbedListeners()
  })
}

function patchHistoryMethod(
  history: History,
  method: "pushState" | "replaceState",
  isActive: () => boolean,
): (() => void) | null {
  const original = history[method]
  if (typeof original !== "function") return null
  const wrapped: typeof original = function historyMethod(this: History, ...args) {
    const result = original.apply(this, args)
    if (isActive()) scheduleEmbedNotify()
    return result
  }
  try {
    history[method] = wrapped
  } catch {
    return null
  }
  return () => {
    try {
      if (history[method] === wrapped) history[method] = original
    } catch {}
  }
}

function patchHistoryForEmbed(): () => void {
  const win = window
  let active = true
  const isActive = () => active
  const history = win.history
  const restorePush = history ? patchHistoryMethod(history, "pushState", isActive) : null
  const restoreReplace = history ? patchHistoryMethod(history, "replaceState", isActive) : null
  win.addEventListener("popstate", notifyEmbedListeners)
  return () => {
    active = false
    win.removeEventListener("popstate", notifyEmbedListeners)
    restorePush?.()
    restoreReplace?.()
  }
}

function subscribeEmbeddedContext(onChange: () => void) {
  embedListeners.add(onChange)
  if (!restoreHistoryPatch) restoreHistoryPatch = patchHistoryForEmbed()
  return () => {
    embedListeners.delete(onChange)
    if (embedListeners.size === 0 && restoreHistoryPatch) {
      restoreHistoryPatch()
      restoreHistoryPatch = null
    }
  }
}

function getEmbeddedServerSnapshot(): boolean {
  return false
}

function useStoredAnalyticsConsent(syncGoogleConsent = false, pathname?: string | null, disabled = false) {
  const [ready, setReady] = useAtom(useCreateAtom(false))
  const [decision, setDecision] = useAtom(useCreateAtom<AnalyticsConsentDecision | null>(null))
  const [nativeMobile, setNativeMobile] = useAtom(useCreateAtom(false))
  const decisionRef = useRef<AnalyticsConsentDecision | null>(null)

  useEffect(() => {
    const native = isTauri()
    if (syncGoogleConsent && native) {
      Object.defineProperty(window, GA_DISABLE, {
        configurable: true,
        get: () => readAnalyticsConsent() !== "granted" || !isTrackablePublicPath(window.location.pathname),
      })
    }
    if (disabled) {
      setReady(false)
      if (syncGoogleConsent && !native) applyGoogleConsent("denied", "update", "denied")
      return
    }
    const refresh = (announce = false, initial = false) => {
      const next = readAnalyticsConsent()
      if (syncGoogleConsent && next === "denied") {
        clearLandingAttribution()
        document.getElementById("alook-product-events")?.remove()
        document.getElementById(GOOGLE_ADS_SIGNUP_FRAME_ID)?.remove()
      }
      const changed = next !== decisionRef.current
      if (syncGoogleConsent && (changed || initial)) {
        if (!native) {
          const decision = isTrackablePublicPath(window.location.pathname) ? next ?? "granted" : "denied"
          applyGoogleConsent(decision, "update", window.location.origin === ANALYTICS_ORIGIN ? decision : "denied")
        }
        else if (initial && next === "granted") applyGoogleConsent(next, "default")
      }
      if (syncGoogleConsent && !native && !initial && next === "denied"
        && decisionRef.current === "granted" && isTrackablePublicPath(window.location.pathname)) {
        reloadAnalyticsDocument()
      }
      decisionRef.current = next
      setDecision(next)
      if (syncGoogleConsent && announce && changed) announceAnalyticsConsent(next ?? "denied")
    }
    const onChange = (event: Event) => {
      if (!native) {
        refresh()
        return
      }
      const next = (event as CustomEvent<AnalyticsConsentDecision>).detail
      if (next !== "granted" && next !== "denied") return
      if (syncGoogleConsent) {
        applyGoogleConsent(next, decisionRef.current === null ? "default" : "update")
      }
      decisionRef.current = next
      setDecision(next)
    }
    const onCookieChange = (event: CookieChangeEvent) => {
      if ([...event.changed, ...event.deleted].some(cookie => cookie.name === ANALYTICS_CONSENT_COOKIE)) {
        refresh(true)
      }
    }
    const onResume = () => refresh(true)
    const onVisibility = () => {
      if (document.visibilityState === "visible") onResume()
    }
    window.addEventListener(ANALYTICS_CONSENT_CHANGE_EVENT, onChange)
    let cookieStore: CookieStore | undefined
    if (!native) {
      if (syncGoogleConsent) {
        try {
          cookieStore = window.cookieStore
          cookieStore?.addEventListener("change", onCookieChange)
        } catch {
          cookieStore = undefined
        }
      }
      window.addEventListener("focus", onResume)
      window.addEventListener("pageshow", onResume)
      document.addEventListener("visibilitychange", onVisibility)
    }
    refresh(!native, true)
    setNativeMobile(native && isMobile())
    setReady(true)
    return () => {
      window.removeEventListener(ANALYTICS_CONSENT_CHANGE_EVENT, onChange)
      cookieStore?.removeEventListener("change", onCookieChange)
      window.removeEventListener("focus", onResume)
      window.removeEventListener("pageshow", onResume)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [disabled, pathname, setDecision, setNativeMobile, setReady, syncGoogleConsent])

  return { ready, decision, nativeMobile }
}

function useAnalyticsConsentChoice() {
  const [saving, setSaving] = useAtom(useCreateAtom<AnalyticsConsentDecision | null>(null))
  const [error, setError] = useAtom(useCreateAtom(false))

  const choose = useCallback(async (decision: AnalyticsConsentDecision) => {
    setSaving(decision)
    setError(false)
    try {
      await persistAnalyticsConsent(decision)
      announceAnalyticsConsent(decision)
      if (!isTauri()) reloadAnalyticsDocument()
    } catch {
      setError(true)
    } finally {
      setSaving(null)
    }
  }, [setError, setSaving])

  return { choose, saving, error }
}

const CONSENT_AVATAR_SLOTS = [
  "left-0 -rotate-7 delay-50",
  "left-7.25 rotate-3 delay-110",
  "left-14.5 rotate-8 delay-170",
] as const

function ConsentButtons({
  saving,
  onChoose,
}: {
  saving: AnalyticsConsentDecision | null
  onChoose: (decision: AnalyticsConsentDecision) => void
}) {
  const [avatarSeeds, setAvatarSeeds] = useAtom(useCreateAtom([
    "analytics-consent-lantern",
    "analytics-consent-pocket",
    "analytics-consent-orbit",
  ]))

  useEffect(() => {
    setAvatarSeeds(Array.from({ length: 3 }, (_, index) => (
      globalThis.crypto?.randomUUID?.() ?? `analytics-consent-${Date.now()}-${index}`
    )))
  }, [setAvatarSeeds])

  return (
    <div className="grid w-full shrink-0 grid-cols-2 items-end gap-2.25 sm:w-auto">
      <Button
        variant="outline"
        size="lg"
        type="button"
        className="relative z-1 h-10 px-4"
        disabled={saving !== null}
        data-testid={publicTid.analyticsConsentNecessary}
        onClick={() => onChoose("denied")}
      >
        {saving === "denied" ? community_settings_saving() : legal_analytics_only_necessary()}
      </Button>
      <span className="group relative block pt-7.5">
        <span
          className="pointer-events-none absolute top-0 right-2 z-0 block h-8 w-22.5"
          aria-hidden="true"
          data-testid={publicTid.analyticsConsentAvatarCluster}
        >
          {avatarSeeds.map((seed, index) => (
            <span
              className={`absolute bottom-0 block size-7.5 origin-bottom translate-y-px drop-shadow-sm transition-transform duration-300 ease-out group-focus-within:-translate-y-2 group-focus-within:-rotate-6 group-hover:-translate-y-2 group-hover:-rotate-6 motion-reduce:transition-none ${CONSENT_AVATAR_SLOTS[index] ?? ""}`}
              key={seed}
            >
              <GeneratedAvatar seed={seed} size="100%" className="size-full rounded-lg" />
            </span>
          ))}
        </span>
        <Button
          type="button"
          variant="default"
          size="lg"
          className="relative z-1 h-10 w-full px-4"
          disabled={saving !== null}
          data-testid={publicTid.analyticsConsentAllow}
          onClick={() => onChoose("granted")}
        >
          {saving === "granted" ? community_settings_saving() : legal_analytics_allow()}
        </Button>
      </span>
    </div>
  )
}

export function AnalyticsConsent() {
  const pathname = usePathname()
  const embedded = useSyncExternalStore(
    subscribeEmbeddedContext,
    isEmbeddedAnalyticsContext,
    getEmbeddedServerSnapshot,
  )
  const { ready, decision, nativeMobile } = useStoredAnalyticsConsent(true, pathname, embedded)
  const afterWindowLoad = useAfterWindowLoad()
  const defaultStarted = useRef(false)

  useEffect(() => {
    if (embedded || !ready || !afterWindowLoad || nativeMobile || decision !== null || defaultStarted.current) return
    if (!pathname || !isPublicAnalyticsPath(pathname)) return
    defaultStarted.current = true
    void persistAnalyticsConsent("granted").then(() => announceAnalyticsConsent("granted")).catch(() => {})
  }, [afterWindowLoad, decision, embedded, nativeMobile, pathname, ready])

  const googleAllowed = !embedded && ready && afterWindowLoad && !!pathname && isPublicAnalyticsPath(pathname)
    && (!isTauri() || decision === "granted")
  const allowed = googleAllowed && (isTauri() ? decision === "granted" : decision !== "denied")
  useEffect(() => {
    if (!isTauri() && allowed) startGoogleAds()
    if (!embedded && isTauri() && decision === "granted") {
      googleCommand("set", "page_referrer", publicAnalyticsReferrer(document.referrer, window.location.origin))
    }
  }, [allowed, decision, embedded, pathname])

  useEffect(() => {
    if (embedded || !afterWindowLoad || decision === "denied") return
    let active = true
    let detach: (() => void) | null = null
    void import("@/lib/perf/slow-interaction-telemetry")
      .then((mod) => {
        if (active) detach = mod.attachSlowInteractionTelemetry()
      })
      .catch(() => {})
    return () => {
      active = false
      detach?.()
    }
  }, [afterWindowLoad, decision, embedded])

  return (
    <>
      {googleAllowed && (isTauri() || window.location.origin === ANALYTICS_ORIGIN) ? <GoogleTagManager gtmId={GTM_ID} /> : null}
      {allowed ? (
        <iframe
          key={pathname}
          title={legal_analytics_ahrefs_title()}
          data-testid={publicTid.ahrefsAnalyticsFrame}
          className="hidden"
          hidden aria-hidden="true"
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={`<title>Alook</title><script async src="https://analytics.ahrefs.com/analytics.js" data-key="Td2Wr/poHD0pDEV30W9xMw" data-page-location="${new URL(pathname!, window.location.origin).href.replace(/"/g, "%22")}"></script>`}
        />
      ) : null}
    </>
  )
}
export function AnalyticsPreferenceControl() {
  const { ready, decision } = useStoredAnalyticsConsent()
  const { choose, saving, error } = useAnalyticsConsentChoice()
  const status = decision === "granted"
    ? legal_analytics_status_allowed()
    : decision === "denied"
      ? legal_analytics_status_off()
      : legal_analytics_status_default()

  return (
    <section
      id="analytics-choices"
      className={`${technostalgia.theme} relative isolate mb-12 grid grid-cols-1 items-stretch gap-3.5 rounded-(--radius) border border-border bg-card p-5.5 text-foreground shadow-(--e1) sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-6`}
      data-testid={publicTid.analyticsPreferenceControl}
    >
      <div className="min-w-0 flex-1">
        <p className="m-0 mb-1 font-sans text-xs leading-snug font-semibold tracking-widest text-muted-foreground">
          {legal_analytics_eyebrow()}
        </p>
        <h2 className="m-0 font-sans text-3xl leading-tight font-semibold tracking-normal text-foreground">
          {legal_analytics_heading()}
        </h2>
        <p className="m-0 mt-1.5 font-sans text-sm leading-relaxed text-muted-foreground">
          {ready ? status : legal_analytics_reading_choice()}
          {legal_analytics_google_ads_note()}
        </p>
        {error ? (
          <p className="m-0 mt-1.5 font-sans text-sm leading-relaxed text-destructive" role="alert">
            {legal_analytics_save_error()}
          </p>
        ) : null}
      </div>
      <ConsentButtons saving={saving} onChoose={choose} />
    </section>
  )
}
