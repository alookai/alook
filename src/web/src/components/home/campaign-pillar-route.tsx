import type { Metadata } from "next"
import { HandAccent } from "@/components/brand/hand-accent"
import { LANDING_RELEASE_PREVIEW } from "@/lib/changelog-summary"
import type { PublicLocale } from "@/lib/i18n/public-routes"
import { buildRootPillarSchema } from "@/lib/seo/json-ld"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import {
  CAMPAIGN_LANDING_PAGES,
  type CampaignLandingVariant,
} from "./campaign-landing-content"
import { CampaignLandingPage } from "./campaign-landing-page"
import { CAMPAIGN_PILLAR_CONTENT } from "./campaign-pillar-content"
import { CampaignPillarSections } from "./campaign-pillar-sections"

export function buildCampaignPageMetadata(
  variant: CampaignLandingVariant,
  locale: PublicLocale = "en",
): Metadata {
  const page = CAMPAIGN_LANDING_PAGES[variant]
  return buildPublicPageMetadata({
    title: page.meta.title,
    description: page.meta.description,
    path: page.path,
    locale,
    alternateTypes: { "text/markdown": `${page.path}.md` },
  })
}

export function CampaignPillarRoute({
  variant,
  locale = "en",
}: {
  variant: CampaignLandingVariant
  locale?: PublicLocale
}) {
  const page = CAMPAIGN_LANDING_PAGES[variant]
  const pillar = CAMPAIGN_PILLAR_CONTENT[variant]
  const schemaJson = buildRootPillarSchema({
    title: page.meta.title,
    description: page.meta.description,
    path: page.path,
    breadcrumbLabel: pillar.breadcrumbLabel,
    dateModified: pillar.lastModified,
    locale,
  })

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: schemaJson }} />
      <CampaignLandingPage
        variant={variant}
        releasePreview={LANDING_RELEASE_PREVIEW}
        pillarSlot={<CampaignPillarSections pillar={pillar} locale={locale} />}
        faq={{
          faqs: pillar.faq.items,
          kicker: pillar.faq.kicker,
          heading: (
            <>
              {pillar.faq.headingLead}{" "}
              <HandAccent>{pillar.faq.headingAccent}</HandAccent>
            </>
          ),
          description: pillar.faq.description,
        }}
      />
    </>
  )
}
