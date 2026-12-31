import { Suspense } from "react"
import type { Metadata } from "next"
import { LOCALE_DICT_URLS } from "#paraglide/dict-manifest"
import { buildClientShellDictBootstrapScript } from "@/lib/i18n/locale"
import { DashboardShellClient } from "./dashboard-shell-client"

export const dynamic = "force-static"

export const metadata: Metadata = {
  referrer: "no-referrer",
  robots: { index: false, follow: false },
}

export default function PublicDashboardPage() {
  const clientShellDictScript = buildClientShellDictBootstrapScript(LOCALE_DICT_URLS)
  return (
    <>
      {clientShellDictScript
        ? <script dangerouslySetInnerHTML={{ __html: clientShellDictScript }} />
        : null}
      <Suspense fallback={null}>
        <DashboardShellClient />
      </Suspense>
    </>
  )
}
