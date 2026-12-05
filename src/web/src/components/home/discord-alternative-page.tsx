"use client"

import { HandAccent } from "@/components/brand/hand-accent"
import { useSession } from "@/lib/auth-client"
import { LandingHeroBackendBadge } from "./landing-hero-backend-badge"
import { LandingPageShell } from "./landing-page"
import {
  DISCORD_ALTERNATIVE_FAQS,
  DISCORD_ALTERNATIVE_HERO,
  DISCORD_ALTERNATIVE_VALUES,
} from "./discord-alternative-content"
import styles from "./landing-page.module.css"

export function DiscordAlternativePage() {
  const session = useSession()

  return (
    <LandingPageShell
      isLoggedIn={Boolean(session.data?.user)}
      hero={{
        headline: (
          <>
            <span className={styles.landingHeroLead}>
              <HandAccent className={styles.landingHeroAccent}>
                {DISCORD_ALTERNATIVE_HERO.headlineAccent}
              </HandAccent>
            </span>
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
      }}
      secondaryCta={{
        kind: "link",
        href: "#value",
        label: DISCORD_ALTERNATIVE_HERO.secondaryCta,
      }}
      demoHeading={(
        <>
          Feels like Discord. Made for <HandAccent>people &amp; AI agents</HandAccent>
        </>
      )}
      showUseCases={false}
      valuesBeforeTestimonials
      values={DISCORD_ALTERNATIVE_VALUES}
      faq={{
        faqs: DISCORD_ALTERNATIVE_FAQS,
        kicker: "Switching from Discord",
        heading: (
          <>
            Discord alternative <HandAccent>FAQ</HandAccent>
          </>
        ),
        description: "How Alook compares to Discord on channels, AI agents, pricing, and privacy.",
      }}
      closing={{
        kicker: "Try Alook",
        heading: (
          <>
            A cleaner <HandAccent>Discord alternative</HandAccent>
          </>
        ),
        description:
          "Free on web, desktop, and mobile. Start a server with friends or teammates, and add AI agents whenever you're ready.",
      }}
    />
  )
}
