"use client"

import type { ReactNode } from "react"
import { HandAccent } from "@/components/brand/hand-accent"
import { useSession } from "@/lib/auth-client"
import type { LandingReleasePreview } from "@/lib/changelog-summary"
import {
  CAMPAIGN_LANDING_PAGES,
  type CampaignLandingVariant,
} from "./campaign-landing-content"
import { LandingPageShell, type LandingPageFaq } from "./landing-page"
import styles from "./landing-page.module.css"

export function CampaignLandingPage({
  variant,
  pillarSlot,
  faq,
  releasePreview,
}: {
  variant: CampaignLandingVariant
  pillarSlot?: ReactNode
  faq?: LandingPageFaq
  releasePreview?: LandingReleasePreview
}) {
  const session = useSession()
  const content = CAMPAIGN_LANDING_PAGES[variant]

  return (
    <LandingPageShell
      isLoggedIn={Boolean(session.data?.user)}
      releasePreview={releasePreview}
      hero={{
        headline: (
          <>
            <span className={styles.landingHeroLead}>
              <HandAccent className={styles.landingHeroAccent}>
                {content.hero.headlineAccent}
              </HandAccent>
            </span>{" "}
            <br />
            <span className={styles.landingHeroLead}>
              {content.hero.headlineMiddle}
            </span>{" "}
            <br />
            <span className={styles.landingHeroTail}>
              {content.hero.headlineTail}
            </span>
          </>
        ),
        subline: content.hero.subline,
        loggedOutCta: content.hero.loggedOutCta,
        loggedInCta: content.hero.loggedInCta,
        trustPoints: content.hero.trustPoints,
        desktopBenefitNote: content.hero.desktopBenefitNote,
        desktopDownloadSurface: content.hero.desktopDownloadSurface,
        desktopDownloadRef: content.hero.desktopDownloadRef,
        webCtaLabel: content.hero.webCtaLabel,
        webCtaHref: content.hero.webCtaHref,
        webCtaName: content.hero.webCtaName,
        expectationNote: content.hero.expectationNote,
      }}
      demoHeading={(
        <>
          {content.demoHeading.lead} <HandAccent>{content.demoHeading.accent}</HandAccent>
        </>
      )}
      showUseCases={false}
      showTestimonialsAndGallery={false}
      values={content.values}
      bodySlot={pillarSlot}
      faq={faq}
      closing={{
        kicker: content.closing.kicker,
        heading: (
          <>
            {content.closing.headingLead}{" "}
            <HandAccent>{content.closing.headingAccent}</HandAccent>
          </>
        ),
        description: content.closing.description,
      }}
    />
  )
}
