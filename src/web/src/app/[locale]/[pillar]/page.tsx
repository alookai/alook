import type { Metadata } from "next"
import { notFound } from "next/navigation"
import {
  buildCampaignPageMetadata,
  CampaignPillarRoute,
} from "@/components/home/campaign-pillar-route"
import {
  fromLocaleUrlSegment,
  isWave1CampaignPillarSlug,
  LOCALE_URL_SEGMENTS,
  WAVE1_CAMPAIGN_PILLAR_SLUGS,
} from "@/lib/i18n/public-routes"

export const dynamicParams = false

export function generateStaticParams() {
  return LOCALE_URL_SEGMENTS.flatMap((locale) =>
    WAVE1_CAMPAIGN_PILLAR_SLUGS.map((pillar) => ({ locale, pillar })),
  )
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string; pillar: string }>
}): Promise<Metadata> {
  const { locale: segment, pillar } = await params
  const locale = fromLocaleUrlSegment(segment)
  if (!locale || !isWave1CampaignPillarSlug(pillar)) return {}
  return buildCampaignPageMetadata(pillar, locale)
}

export default async function LocalizedCampaignPillarPage({
  params,
}: {
  params: Promise<{ locale: string; pillar: string }>
}) {
  const { locale: segment, pillar } = await params
  const locale = fromLocaleUrlSegment(segment)
  if (!locale || !isWave1CampaignPillarSlug(pillar)) notFound()
  return <CampaignPillarRoute variant={pillar} locale={locale} />
}
