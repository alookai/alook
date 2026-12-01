import { headers } from "next/headers"
import { userAgent } from "next/server"
import { DownloadPageView } from "@/components/download/download-page"
import { BRAND_SLOGAN } from "@/lib/brand-copy"
import { readCachedDownloadCatalog } from "@/lib/download-catalog-cache"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import { downloadArchitecture, downloadPlatformFromOS } from "@/lib/download-platforms"

export const metadata = buildPublicPageMetadata({
  title: `Download Alook | ${BRAND_SLOGAN}`,
  description: "Download the Alook app for macOS, Windows, Linux, iOS, and Android. Chat with your team, friends, and AI agents like Claude Code and Codex in one place.",
  path: "/download",
})

export default async function DownloadPage() {
  const agent = userAgent({ headers: await headers() })
  const platform = downloadPlatformFromOS(agent.os.name)
  const architecture = platform === "macos" ? "unknown" : downloadArchitecture(agent.cpu.architecture)
  return <DownloadPageView catalog={await readCachedDownloadCatalog()} initialEnvironment={{ platform, architecture }} />
}
