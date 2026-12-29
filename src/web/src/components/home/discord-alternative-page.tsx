"use client"

import type { ReactNode } from "react"
import * as m from "#paraglide/messages"
import { HandAccent } from "@/components/brand/hand-accent"
import { useSession } from "@/lib/auth-client"
import type { LandingReleasePreview } from "@/lib/changelog-summary"
import { LandingHeroBackendBadge } from "./landing-hero-backend-badge"
import { LandingPageShell } from "./landing-page"
import { LANDING_HERO } from "./landing-content"
import {
  DISCORD_ALTERNATIVE_FAQS,
  DISCORD_ALTERNATIVE_HERO,
  DISCORD_ALTERNATIVE_VALUES,
} from "./discord-alternative-content"
import styles from "./landing-page.module.css"

export function DiscordAlternativePage({
  pillarSlot,
  releasePreview,
}: {
  pillarSlot?: ReactNode
  releasePreview?: LandingReleasePreview
}) {
  const session = useSession()

  return (
    <LandingPageShell
      isLoggedIn={Boolean(session.data?.user)}
      releasePreview={releasePreview}
      hero={{
        headline: (
          <>
            <span className={styles.landingHeroLead}>
              <HandAccent className={styles.landingHeroAccent}>
                {DISCORD_ALTERNATIVE_HERO.headlineAccent}
              </HandAccent>
            </span>{" "}
            <br />
            <span className={styles.landingHeroTail}>
              {DISCORD_ALTERNATIVE_HERO.headlineConnector}{" "}
              <LandingHeroBackendBadge />
            </span>
          </>
        ),
        subline: DISCORD_ALTERNATIVE_HERO.subline,
        loggedOutCta: DISCORD_ALTERNATIVE_HERO.loggedOutCta,
        loggedInCta: DISCORD_ALTERNATIVE_HERO.loggedInCta,
        trustPoints: LANDING_HERO.trustPoints,
      }}
      demoHeading={(
        <>
          {m.campaign_discord_demo_lead()}{" "}
          <HandAccent>{m.campaign_discord_demo_accent()}</HandAccent>
        </>
      )}
      showUseCases={false}
      showTestimonialsAndGallery={false}
      values={DISCORD_ALTERNATIVE_VALUES}
      bodySlot={pillarSlot}
      faq={{
        faqs: DISCORD_ALTERNATIVE_FAQS,
        kicker: m.common_faq(),
        heading: (
          <>
            {m.campaign_discord_faq_heading_prefix()}{" "}
            <HandAccent>
              <span translate="no">Discord</span>
            </HandAccent>
          </>
        ),
        description: m.campaign_discord_faq_desc(),
      }}
      closing={{
        kicker: m.common_action_try_alook(),
        heading: (
          <>
            {m.campaign_discord_closing_heading_lead()}{" "}
            <HandAccent>{m.campaign_discord_closing_heading_accent()}</HandAccent>
          </>
        ),
        description: m.campaign_discord_closing_desc(),
      }}
    />
  )
}
