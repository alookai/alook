"use client"

import { HandAccent } from "@/components/brand/hand-accent"
import { useSession } from "@/lib/auth-client"
import { LandingPageShell } from "./landing-page"
import {
  MULTIPLAYER_AI_HERO,
  MULTIPLAYER_AI_TESTIMONIALS,
  MULTIPLAYER_AI_VALUES,
} from "./multiplayer-ai-content"
import styles from "./landing-page.module.css"

export function MultiplayerAiPage() {
  const session = useSession()

  return (
    <LandingPageShell
      isLoggedIn={Boolean(session.data?.user)}
      hero={{
        headline: (
          <>
            <span className={styles.landingHeroLead}>
              <HandAccent className={styles.landingHeroAccent}>
                {MULTIPLAYER_AI_HERO.headlineAccent}
              </HandAccent>
            </span>
            <br />
            <span className={styles.landingHeroLead}>
              {MULTIPLAYER_AI_HERO.headlineMiddle}
            </span>
            <br />
            <span className={styles.landingHeroTail}>
              {MULTIPLAYER_AI_HERO.headlineTail}
            </span>
          </>
        ),
        subline: MULTIPLAYER_AI_HERO.subline,
        loggedOutCta: MULTIPLAYER_AI_HERO.loggedOutCta,
        loggedInCta: MULTIPLAYER_AI_HERO.loggedInCta,
        trustPoints: MULTIPLAYER_AI_HERO.trustPoints,
      }}
      secondaryCta={{
        kind: "link",
        href: "#workspace",
        label: MULTIPLAYER_AI_HERO.secondaryCta,
      }}
      demoHeading={(
        <>
          One shared room. <HandAccent>Humans and AI together.</HandAccent>
        </>
      )}
      showUseCases={false}
      valuesBeforeTestimonials
      values={MULTIPLAYER_AI_VALUES}
      testimonials={MULTIPLAYER_AI_TESTIMONIALS}
      closing={{
        kicker: "Try Alook",
        heading: (
          <>
            Bring your team into the <HandAccent>conversation</HandAccent>
          </>
        ),
        description:
          "Start a free room on web, desktop, or mobile. Connect your local AI agents and invite teammates or clients into the chat.",
      }}
    />
  )
}
