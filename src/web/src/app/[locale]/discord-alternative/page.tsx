import type { Metadata } from "next"
import { notFound } from "next/navigation"
import * as m from "#paraglide/messages"
import { DISCORD_ALTERNATIVE_PILLAR } from "@/components/home/campaign-pillar-content"
import { CampaignPillarSections } from "@/components/home/campaign-pillar-sections"
import {
  DISCORD_ALTERNATIVE_META_DESCRIPTION,
  DISCORD_ALTERNATIVE_META_TITLE,
} from "@/components/home/discord-alternative-content"
import { DiscordAlternativePage } from "@/components/home/discord-alternative-page"
import { LANDING_RELEASE_PREVIEW } from "@/lib/changelog-summary"
import {
  fromLocaleUrlSegment,
  generateLocalizedStaticParams,
} from "@/lib/i18n/public-routes"
import { buildRootPillarSchema } from "@/lib/seo/json-ld"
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
  return buildPublicPageMetadata({
    title: DISCORD_ALTERNATIVE_META_TITLE,
    description: DISCORD_ALTERNATIVE_META_DESCRIPTION,
    path: "/discord-alternative",
    locale,
    alternateTypes: { "text/markdown": "/discord-alternative.md" },
  })
}

export default async function LocalizedDiscordAlternativePage({
  params,
}: {
  params: Promise<{ locale: string }>
}) {
  const { locale: segment } = await params
  const locale = fromLocaleUrlSegment(segment)
  if (!locale) notFound()
  const pageSchemaJson = buildRootPillarSchema({
    title: DISCORD_ALTERNATIVE_META_TITLE,
    description: DISCORD_ALTERNATIVE_META_DESCRIPTION,
    path: "/discord-alternative",
    breadcrumbLabel: m.nav_discord_alternative(),
    dateModified: DISCORD_ALTERNATIVE_PILLAR.lastModified,
    locale,
  })
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: pageSchemaJson }} />
      <DiscordAlternativePage
        releasePreview={LANDING_RELEASE_PREVIEW}
        pillarSlot={<CampaignPillarSections pillar={DISCORD_ALTERNATIVE_PILLAR} locale={locale} />}
      />
    </>
  )
}
