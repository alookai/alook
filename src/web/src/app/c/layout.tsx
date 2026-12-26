import "@/app/community-utilities.css"
import "@/components/brand/technostalgia-community.css"
import { Suspense } from "react"
import type { Metadata, Viewport } from "next"
import { CommunityLayoutClient } from "./community-layout-client"
import { CommunityAccountPendingFrame } from "@/components/community/shell/community-account-pending-frame"
import { literata } from "@/app/fonts"
import { communityViewport } from "@/lib/seo/site-metadata"

export const viewport: Viewport = communityViewport
export const metadata: Metadata = { robots: { index: false, follow: false } }

export default function CommunityLayout() {
  return <div className={`contents ${literata.variable}`} data-community-shell="public" data-alook="community-shell">
    <Suspense fallback={<CommunityAccountPendingFrame pathname="/c" />}>
      <CommunityLayoutClient />
    </Suspense>
  </div>
}
