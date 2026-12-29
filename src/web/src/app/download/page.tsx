import * as m from "#paraglide/messages"
import { DownloadPageClient } from "@/components/download/download-page-client"
import { BRAND_SLOGAN } from "@/lib/brand-copy"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"

export const metadata = buildPublicPageMetadata({
  title: m.download_meta_title({ slogan: BRAND_SLOGAN }),
  description: m.download_meta_description(),
  path: "/download",
})

export default function DownloadPage() {
  return <DownloadPageClient />
}
