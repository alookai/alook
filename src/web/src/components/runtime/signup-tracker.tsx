"use client"

import { useEffect } from "react"
import { isMobile, isTauri } from "@alook/shared/mode"
import { readAnalyticsConsent } from "@/lib/analytics-consent"
import { captureAnalyticsOwner } from "@/lib/analytics-owner"
import { clearFirstTouchAttribution, syncSignupAttribution } from "@/lib/first-touch-attribution"
import { consumeAuthEntrySource } from "@/lib/landing-sign-in-cta"
import {
  armFirstHumanMessageActivation,
  bindPendingFirstHumanMessageAccount,
  captureProductAnalytics,
  clearUnboundFirstHumanMessageActivation,
  type ProductAnalyticsInput,
} from "@/lib/product-analytics"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"

const SIGN_IN_COOKIE = "is_sign_in"
const NEW_SIGNUP_COOKIE = "is_new_signup"

function readCookie(name: string): string | null {
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`))
  return match ? match[1] : null
}

function clearCookie(name: string) {
  document.cookie = `${name}=; max-age=0; path=/`
}

export function SignupTracker({
  redirectTo,
  skipOnboarding = false,
}: {
  redirectTo?: string
  skipOnboarding?: boolean
} = {}) {
  const router = useRouter()
  const registry = useOptionalCommunityDbRegistry()

  useEffect(() => {
    const assertCurrent = registry ? captureAnalyticsOwner(registry.runtime.lifecycle) : undefined
    const track = (input: ProductAnalyticsInput) => assertCurrent ? captureProductAnalytics(input, assertCurrent) : captureProductAnalytics(input)
    const signedIn = readCookie(SIGN_IN_COOKIE)
    const newSignup = readCookie(NEW_SIGNUP_COOKIE)
    if (!signedIn && !newSignup) {
      if (registry?.accountId) bindPendingFirstHumanMessageAccount(registry.accountId)
      return
    }
    if (signedIn) clearCookie(SIGN_IN_COOKIE)
    if (newSignup) clearCookie(NEW_SIGNUP_COOKIE)
    const entrySource = consumeAuthEntrySource()
    if (newSignup) {
      void track({ event: "sign_up", method: newSignup, entrySource })
      const nativeClient = isTauri() ? (isMobile() ? "mobile" : "desktop") : null
      const stampedByNativeExchange = nativeClient !== null
        && (newSignup === "google" || newSignup === "github" || newSignup === "apple")
      if (stampedByNativeExchange) {
        clearFirstTouchAttribution()
      } else {
        void syncSignupAttribution({
          entrySource,
          signupMethod: newSignup,
          consentDenied: readAnalyticsConsent() === "denied",
          nativeClient,
        })
      }
      armFirstHumanMessageActivation({ accountId: registry?.accountId ?? null, entrySource })
      if (skipOnboarding || !redirectTo) return
      if (redirectTo.startsWith("/c/")) {
        if (!registry?.runtime.lifecycle.get().active) return
        router.replace(redirectTo)
        return
      }
      window.location.replace(redirectTo)
      return
    }
    if (signedIn) {
      clearFirstTouchAttribution()
      clearUnboundFirstHumanMessageActivation()
      void track({ event: "sign_in_success", method: signedIn, entrySource })
    }
  }, [skipOnboarding, redirectTo, router, registry])

  return null
}
