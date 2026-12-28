"use client"

import { HandAccent } from "@/components/brand/hand-accent"
import { useSession } from "@/lib/auth-client"
import type { ChangelogSummaryEntry } from "@/lib/changelog-summary"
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
  releaseEntries,
}: {
  releaseEntries?: readonly ChangelogSummaryEntry[]
}) {
  const session = useSession()

  return (
    <LandingPageShell
      isLoggedIn={Boolean(session.data?.user)}
      releaseEntries={releaseEntries}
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
          Feels like Discord. <HandAccent>Look inside</HandAccent>
        </>
      )}
      showUseCases={false}
      valuesBeforeTestimonials
      values={DISCORD_ALTERNATIVE_VALUES}
      faq={{
        faqs: DISCORD_ALTERNATIVE_FAQS,
        kicker: "FAQ",
        heading: (
          <>
            Switching from <HandAccent>Discord</HandAccent>
          </>
        ),
        description: "Common questions on channels, AI agents, pricing, and privacy.",
      }}
      closing={{
        kicker: "Try Alook",
        heading: (
          <>
            Keep the channels. <HandAccent>Skip the bloat</HandAccent>
          </>
        ),
        description:
          "Start a free server on web, desktop, or mobile. Connect your local AI agents and invite teammates or clients into the room.",
      }}
    />
  )
}
