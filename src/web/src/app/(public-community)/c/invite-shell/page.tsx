import { Suspense } from "react"
import type { Metadata } from "next"
import { InviteShellClient } from "./invite-shell-client"

export const dynamic = "force-static"

export const metadata: Metadata = {
  // Invite tokens must not leave the document through Referer.
  referrer: "no-referrer",
  robots: { index: false, follow: false },
}

export default function InviteShellPage() {
  return (
    <Suspense fallback={null}>
      <InviteShellClient />
    </Suspense>
  )
}
