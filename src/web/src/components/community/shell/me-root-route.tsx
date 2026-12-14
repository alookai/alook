"use client"

import { useEffect } from "react"
import { useCommunityModuleLocation } from "@/contexts/community/module-route"
import { useBreakpoint } from "@/hooks/use-mobile"
import { CommunityPendingFrame } from "@/components/community/shell/community-pending-frame"
import { useCommunityOnboarding } from "@/lib/community-onboarding"
import { getLastMeLeaf, pickMeLandingLocation } from "@/lib/community/navigation/last-me-location"
import { useSelector } from "@tanstack/react-store"
import { useQueryClient } from "@tanstack/react-query"
import { getCommunityRuntime } from "@/stores/community/runtime"

export default function MeListPage() {
  const { router } = useCommunityModuleLocation()
  const breakpoint = useBreakpoint()
  const onboarding = useCommunityOnboarding()
  const queryClient = useQueryClient()
  const runtime = getCommunityRuntime(queryClient)
  const ownerDeleteRootLanding = useSelector(runtime.serverEject, (state) => state.meRootLanding)
  const destination = breakpoint === "desktop" && !ownerDeleteRootLanding
    ? (onboarding ? "/c/me/machines" : pickMeLandingLocation(getLastMeLeaf()))
    : null

  useEffect(() => {
    if (!destination) return
    if (runtime.serverEject.get().meRootLanding) return
    if (!onboarding && runtime.ui.get().onboardingState) return
    router.replace(destination)
  }, [destination, onboarding, router, runtime])

  return destination ? <CommunityPendingFrame href={destination} /> : null
}
