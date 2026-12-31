"use client"

import { useSession } from "@/lib/auth-session"
import type { LandingReleasePreview } from "@/lib/changelog-summary"
import { LandingPage } from "./landing-page"

export function SessionLandingPage({
  releasePreview,
}: {
  releasePreview?: LandingReleasePreview
}) {
  const session = useSession()
  return <LandingPage isLoggedIn={Boolean(session.data?.user)} releasePreview={releasePreview} />
}
