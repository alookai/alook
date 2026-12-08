"use client"

import { useEffect } from "react"
import { captureAnalyticsOwner } from "@/lib/analytics-owner"
import { captureProductAnalytics, type ProductAnalyticsInput } from "@/lib/product-analytics"
import { usePathname, useRouter } from "next/navigation"
import { startCommunityOnboarding } from "@/lib/community-onboarding"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { resolveCommunityModulePlan } from "@/lib/community/navigation/community-route"

const SIGN_IN_COOKIE = "is_sign_in"
const NEW_SIGNUP_COOKIE = "is_new_signup"
const PENDING_ONBOARDING_COOKIE = "is_pending_onboarding"

function readCookie(name: string): string | null {
  const match = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`))
  return match ? match[1] : null
}

function clearCookie(name: string) {
  document.cookie = `${name}=; max-age=0; path=/`
}

function setPendingOnboardingCookie() {
  const secure = window.location.protocol === "https:" ? "; secure" : ""
  document.cookie = `${PENDING_ONBOARDING_COOKIE}=1; max-age=60; path=/; samesite=lax${secure}`
}

function shouldStayInPlaceForOnboarding(pathname: string | null): boolean {
  if (!pathname) return false
  const plan = resolveCommunityModulePlan(pathname)
  return plan.sidebar.kind === "server"
    || plan.route === "dm-detail"
    || plan.route === "message-resolution"
}

export function SignupTracker({
  redirectTo,
  deferOnboarding = false,
}: {
  redirectTo?: string
  deferOnboarding?: boolean
} = {}) {
  const router = useRouter()
  const pathname = usePathname()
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
    const pendingOnboarding = readCookie(PENDING_ONBOARDING_COOKIE)
    if (signedIn && !newSignup && pendingOnboarding) {
      clearCookie(PENDING_ONBOARDING_COOKIE)
      return
    }
    if (newSignup) {
      clearCookie(NEW_SIGNUP_COOKIE)
      void track({ event: "sign_up", method: newSignup })
      if (deferOnboarding) {
        setPendingOnboardingCookie()
        return
      }
    }
    if (!newSignup && !pendingOnboarding) return
    if (!redirectTo) return
    if (redirectTo.startsWith("/c/")) {
      if (!registry?.runtime.lifecycle.get().active) return
      if (pendingOnboarding) clearCookie(PENDING_ONBOARDING_COOKIE)
      startCommunityOnboarding(registry.runtime)
      if (!shouldStayInPlaceForOnboarding(pathname)) {
        router.replace(redirectTo)
      }
      return
    }
    if (pendingOnboarding) clearCookie(PENDING_ONBOARDING_COOKIE)
    window.location.replace(redirectTo)
  }, [deferOnboarding, pathname, redirectTo, router, registry])

  return null
}
