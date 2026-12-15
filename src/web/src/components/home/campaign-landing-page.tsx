"use client"

import { HandAccent } from "@/components/brand/hand-accent"
import { useSession } from "@/lib/auth-client"
import {
  CAMPAIGN_LANDING_PAGES,
  type CampaignLandingVariant,
} from "./campaign-landing-content"
import { LandingPageShell } from "./landing-page"
import styles from "./landing-page.module.css"

export function CampaignLandingPage({ variant }: { variant: CampaignLandingVariant }) {
  const session = useSession()
  const content = CAMPAIGN_LANDING_PAGES[variant]

  return (
    <LandingPageShell
      isLoggedIn={Boolean(session.data?.user)}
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
      secondaryCta={{
        kind: "link",
        href: "#workspace",
        label: content.hero.secondaryCta,
      }}
      demoHeading={(
        <>
          {content.demoHeading.lead} <HandAccent>{content.demoHeading.accent}</HandAccent>
        </>
      )}
      showUseCases={false}
      valuesBeforeTestimonials
      values={content.values}
      testimonials={content.testimonials}
      closing={{
        kicker: content.closing.kicker,
        heading: (
          <>
            {content.closing.headingLead} <HandAccent>{content.closing.headingAccent}</HandAccent>
          </>
        ),
        description: content.closing.description,
      }}
    />
  )
}
