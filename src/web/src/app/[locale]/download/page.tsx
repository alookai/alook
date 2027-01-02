import type { Metadata } from "next"
import * as m from "#paraglide/messages"
import { DownloadPageClient } from "@/components/download/download-page-client"
import { BRAND_SLOGAN } from "@/lib/brand-copy"
import {
  fromLocaleUrlSegment,
  generateLocalizedStaticParams,
} from "@/lib/i18n/public-routes"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"

export const generateStaticParams = generateLocalizedStaticParams

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>
}): Promise<Metadata> {
  const { locale: segment } = await params
  return buildPublicPageMetadata({
    title: m.download_meta_title({ slogan: BRAND_SLOGAN }),
    description: m.download_meta_description(),
    path: "/download",
    locale: fromLocaleUrlSegment(segment) ?? "en",
  })
}

export default function LocalizedDownloadPage() {
  return <DownloadPageClient />
}
