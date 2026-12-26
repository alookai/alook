import { Suspense } from "react"
import type { Metadata } from "next"
import { DashboardShellClient } from "./dashboard-shell-client"

export const dynamic = "force-static"

export const metadata: Metadata = {
  referrer: "no-referrer",
  robots: { index: false, follow: false },
}

export default function PublicDashboardPage() {
  return (
    <Suspense fallback={null}>
      <DashboardShellClient />
    </Suspense>
  )
}
