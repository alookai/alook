import type { Metadata } from "next"
import { notFound } from "next/navigation"
import {
  fromLocaleUrlSegment,
  generateLocalizedStaticParams,
} from "@/lib/i18n/public-routes"
import { ALOOK_WEBSITE } from "@/lib/seo/entities"
import {
  buildLocalizedHomeWebPageSchema,
  serializeJsonLd,
} from "@/lib/seo/json-ld"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"

export const dynamicParams = false
export const generateStaticParams = generateLocalizedStaticParams

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>
}): Promise<Metadata> {
  const { locale: segment } = await params
  const locale = fromLocaleUrlSegment(segment)
  if (!locale) return {}
  const { LANDING_META_DESCRIPTION, LANDING_META_TITLE } = await import(
    "@/components/home/landing-content"
  )
  return buildPublicPageMetadata({
    title: LANDING_META_TITLE,
    description: LANDING_META_DESCRIPTION,
    path: "/",
    locale,
    alternateTypes: { "text/markdown": "/index.md" },
  })
}

const WEBSITE_SCHEMA_JSON = serializeJsonLd(ALOOK_WEBSITE)

export default async function LocalizedHomePage({
  params,
}: {
  params: Promise<{ locale: string }>
}) {
  const { locale: segment } = await params
  const locale = fromLocaleUrlSegment(segment)
  if (!locale) notFound()
  const [
    { LANDING_META_DESCRIPTION, LANDING_META_TITLE },
    { SessionLandingPage },
    { LANDING_RELEASE_PREVIEW },
  ] = await Promise.all([
    import("@/components/home/landing-content"),
    import("@/components/home/session-landing-page"),
    import("@/lib/changelog-summary"),
  ])
  const webPageSchemaJson = buildLocalizedHomeWebPageSchema({
    title: LANDING_META_TITLE,
    description: LANDING_META_DESCRIPTION,
    locale,
  })
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: WEBSITE_SCHEMA_JSON }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: webPageSchemaJson }}
      />
      <SessionLandingPage releasePreview={LANDING_RELEASE_PREVIEW} />
    </>
  )
}
