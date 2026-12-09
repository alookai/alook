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
        trustPoints: [
          "Free up to 3 bots. No credit card. Open a room in 30 seconds.",
          "Teammates and friends join in any browser. No terminal setup.",
          "Use it just for people, or add local AI tools later.",
        ],
      }}
      secondaryCta={{
        kind: "link",
        href: "#workspace",
        label: DISCORD_ALTERNATIVE_HERO.secondaryCta,
      }}
      demoHeading={(
        <>
          Feels like Discord. <HandAccent>Look inside.</HandAccent>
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
            Keep the channels. <HandAccent>Skip the bloat.</HandAccent>
          </>
        ),
        description:
          "Start a free server on web, desktop, or mobile. Use it just for people, or invite AI agents into the room.",
      }}
    />
  )
}
