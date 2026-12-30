import "@/app/community-utilities.css"
import "@/components/brand/technostalgia-community.css"
import { Suspense } from "react"
import type { Metadata, Viewport } from "next"
import { BUSINESS_SCHEMA_VERSION } from "@alook/shared/business-schema-version"
import { CommunityLayoutClient } from "./community-layout-client"
import { CommunityAccountPendingFrame } from "@/components/community/shell/community-account-pending-frame"
import { communityShellLayoutBootstrapScript } from "@/components/community/shell/shell-frame-geometry"
import { communityViewport } from "@/lib/seo/site-metadata"
import { buildPreHydrationBootGuardScript, WEB_BUILD_ID } from "@/lib/web-build"

export const viewport: Viewport = communityViewport
export const metadata: Metadata = { robots: { index: false, follow: false } }

export default function CommunityLayout() {
  return <div className="contents" data-community-shell="public" data-alook="community-shell">
    <script
      dangerouslySetInnerHTML={{
        __html: buildPreHydrationBootGuardScript(WEB_BUILD_ID, BUSINESS_SCHEMA_VERSION),
      }}
    />
    <script dangerouslySetInnerHTML={{ __html: communityShellLayoutBootstrapScript }} />
    <Suspense fallback={<CommunityAccountPendingFrame pathname="/c" />}>
      <CommunityLayoutClient />
    </Suspense>
  </div>
}
