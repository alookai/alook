"use client"

import { useEffect } from "react"
import { captureAnalyticsOwner } from "@/lib/analytics-owner"
import { captureProductAnalytics, type ProductAnalyticsInput } from "@/lib/product-analytics"
import { useCommunityHistoryRouter as useRouter } from "@/lib/community/navigation/navigation"
import { startCommunityOnboarding } from "@/lib/community-onboarding"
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
    if (signedIn) {
      clearCookie(SIGN_IN_COOKIE)
      void track({ event: "sign_in_success", method: signedIn })
    }
    const newSignup = readCookie(NEW_SIGNUP_COOKIE)
    if (!newSignup) return
    clearCookie(NEW_SIGNUP_COOKIE)
    void track({ event: "sign_up", method: newSignup })
    if (skipOnboarding || !redirectTo) return
    if (redirectTo.startsWith("/c/")) {
      if (!registry?.runtime.lifecycle.get().active) return
      startCommunityOnboarding(registry.runtime)
      router.replace(redirectTo)
      return
    }
    window.location.replace(redirectTo)
  }, [skipOnboarding, redirectTo, router, registry])

  return null
}
