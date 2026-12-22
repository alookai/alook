"use client"

import type { ReactNode } from "react"
import { HandAccent } from "@/components/brand/hand-accent"
import { useSession } from "@/lib/auth-client"
import {
  CAMPAIGN_LANDING_PAGES,
  type CampaignLandingVariant,
} from "./campaign-landing-content"
import { LandingPageShell } from "./landing-page"
import styles from "./landing-page.module.css"

export function CampaignLandingPage({
  variant,
  pillarSlot,
  faqSlot,
}: {
  variant: CampaignLandingVariant
  pillarSlot?: ReactNode
  faqSlot?: ReactNode
}) {
  const session = useSession()
  const content = CAMPAIGN_LANDING_PAGES[variant]

  return (
    <LandingPageShell
      isLoggedIn={Boolean(session.data?.user)}
      primaryCtaMode="download"
      showOpenSourceTrustLink
      secondaryCta={null}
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
      faqSlot={faqSlot}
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
