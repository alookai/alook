import { DownloadPageClient } from "@/components/download/download-page-client"
import { BRAND_SLOGAN } from "@/lib/brand-copy"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"

export const metadata = buildPublicPageMetadata({
  title: `Download Alook | ${BRAND_SLOGAN}`,
  description: "Download the Alook app for macOS, Windows, Linux, iOS, and Android. Chat with your team, friends, and AI agents like Claude Code and Codex in one place.",
  path: "/download",
})

export default function DownloadPage() {
  return <DownloadPageClient />
}
