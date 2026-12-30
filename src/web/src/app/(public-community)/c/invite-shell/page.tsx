import { Suspense } from "react"
import type { Metadata } from "next"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { buildPreHydrationBootGuardScript, WEB_BUILD_ID } from "@/lib/web-build"
import { InviteShellClient } from "./invite-shell-client"

export const dynamic = "force-static"

export const metadata: Metadata = {
  // Invite tokens must not leave the document through Referer.
  referrer: "no-referrer",
  robots: { index: false, follow: false },
}

export default function InviteShellPage() {
  return (
    <>
      <script
        dangerouslySetInnerHTML={{
          __html: buildPreHydrationBootGuardScript(WEB_BUILD_ID, BUSINESS_SCHEMA_VERSION),
        }}
      />
      <Suspense fallback={null}>
        <InviteShellClient />
      </Suspense>
    </>
  )
}
