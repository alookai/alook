"use client"

import { useSession } from "@/lib/auth-client"
import type { ChangelogSummaryEntry } from "@/lib/changelog-summary"
import { LandingPage } from "./landing-page"

export function SessionLandingPage({
  releaseEntries,
}: {
  releaseEntries?: readonly ChangelogSummaryEntry[]
}) {
  const session = useSession()
  return <LandingPage isLoggedIn={Boolean(session.data?.user)} releaseEntries={releaseEntries} />
}
