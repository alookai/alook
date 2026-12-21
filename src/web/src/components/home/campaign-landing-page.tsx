"use client"

import Image from "next/image"
import { useCallback, useRef, useState, type ReactNode } from "react"
import { GeneratedAvatar } from "@/components/avatar/generated-avatar"
import { HandAccent } from "@/components/brand/hand-accent"
import { ThemeToggle } from "@/components/theme/theme-toggle"
import { buttonVariants } from "@/components/ui/button"
import { trackLandingCtaClicked } from "@/lib/analytics"
import { useSession } from "@/lib/auth-client"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import {
  CAMPAIGN_LANDING_PAGES,
  type CampaignLandingVariant,
} from "./campaign-landing-content"
import { DocumentNavigationLink } from "./document-navigation-link"
import { HeroSection } from "./hero-section"
import { LandingClosingCollage } from "./landing-closing-collage"
import { LandingFooter } from "./landing-footer"
import { LANDING_HUMAN_AVATARS } from "./landing-human-avatars"
import { LandingInteractiveDemo } from "./landing-interactive-demo"
import styles from "./landing-page.module.css"
import { PaperFlurry } from "./landing-sky"
import { LandingValueSections } from "./landing-value-sections"
import { MarketingNav } from "./marketing-nav"
import { useLandingScrollSnap } from "./use-landing-scroll-snap"

const CLOSING_COMPANIONS = [
  { seed: "Maya", className: styles.closingCompanionLeft },
  { seed: "Alli", className: styles.closingCompanionTop },
  { seed: "Gus", className: styles.closingCompanionRight },
] as const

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
  const isLoggedIn = Boolean(session.data?.user)
  const content = CAMPAIGN_LANDING_PAGES[variant]
  const page = useRef<HTMLElement>(null)
  useLandingScrollSnap(page)
  const [heroReady, setHeroReady] = useState(false)
  const handleHeroReady = useCallback(() => setHeroReady(true), [])
  const ctaLabel = isLoggedIn ? content.hero.loggedInCta : content.hero.loggedOutCta

  return (
    <main ref={page} className={`landing ${styles.page}`}>
      <MarketingNav
        isLoggedIn={isLoggedIn}
        ctaLabel={ctaLabel}
        homeHref="/"
        revealAfterHero
        collapseLinksOnMobile
        highlightActions
        containerClassName={styles.siteContainer}
        containerTestId={tid.landingHeaderContainer}
      />

      <HeroSection
        onReady={handleHeroReady}
        staticPaper
        desktopSplit
        nextSectionId="workspace"
        isLoggedIn={isLoggedIn}
        headline={(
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
        )}
        subline={content.hero.subline}
        headlineClassName={styles.landingHeroHeadline}
        headlineStyle={{
          lineHeight: 1.1,
          letterSpacing: "-0.035em",
        }}
        typewriterClassName={styles.landingHeroTypewriter}
        typewriterInteraction="hover"
        typewriterPaperHref="#workspace-heading"
        largeCtas
        showCommunityLinks={false}
        showMobileDesktopHint={false}
        primaryCtaMode="app"
        primaryCtaLabel={ctaLabel}
        secondaryCta={{
          kind: "link",
          href: "#workspace",
          label: content.hero.secondaryCta,
        }}
        ctaFootnote={content.hero.trustPoints.length > 0 ? (
          <ul
            aria-label="Key highlights"
            className="mt-1 flex flex-wrap items-center justify-center gap-x-3.5 gap-y-1.5 lg:justify-start"
          >
            {content.hero.trustPoints.map((point) => (
              <li key={point} className="inline-flex items-center gap-1.5 whitespace-nowrap">
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="shrink-0 opacity-75"
                  aria-hidden="true"
                >
                  <polyline points="20 6 9 17 4 12" />
                </svg>
                <span>{point}</span>
              </li>
            ))}
          </ul>
        ) : undefined}
        testId="landing-hero"
        highlightPrimaryCta
        artworkDecoration={<PaperFlurry />}
      />

      <div className={styles.heroThemeToggle}>
        <ThemeToggle />
      </div>

      <LandingInteractiveDemo
        heroReady={heroReady}
        heading={(
          <>
            {content.demoHeading.lead} <HandAccent>{content.demoHeading.accent}</HandAccent>
          </>
        )}
      />

      <LandingValueSections isLoggedIn={isLoggedIn} values={content.values} />

      {pillarSlot}

      {faqSlot}

      <section className={styles.closingSection} data-testid="landing-closing">
        <div data-slot="landing-closing" className={styles.closingCta}>
          <div className={styles.closingCopy}>
            <p className={styles.kicker}>{content.closing.kicker}</p>
            <h2>
              {content.closing.headingLead}{" "}
              <HandAccent>{content.closing.headingAccent}</HandAccent>
            </h2>
            <p>{content.closing.description}</p>
            <div className={styles.closingGathering} data-testid="landing-closing-companions">
              {CLOSING_COMPANIONS.map((companion) => (
                <span
                  key={companion.seed}
                  className={`${styles.closingCompanion} ${companion.className}`}
                  aria-hidden="true"
                >
                  {companion.seed === "Gus" ? (
                    <Image
                      src={LANDING_HUMAN_AVATARS.gus}
                      alt=""
                      width={58}
                      height={58}
                      className={styles.closingAvatar}
                    />
                  ) : (
                    <GeneratedAvatar
                      seed={companion.seed}
                      size="100%"
                      className={styles.closingAvatar}
                    />
                  )}
                </span>
              ))}
              <DocumentNavigationLink
                href={isLoggedIn ? "/c/me" : "/sign-in"}
                data-variant="default"
                className={cn(buttonVariants({ size: "lg" }), "relative z-2 h-12 min-w-56 px-8 text-base")}
                data-testid="landing-closing-open"
                onClick={event => trackLandingCtaClicked({ cta_name: isLoggedIn ? "closing_open_app" : "closing_get_started" }, event)}
              >
                {ctaLabel}{" "}
                <span aria-hidden>↗</span>
              </DocumentNavigationLink>
            </div>
          </div>
          <LandingClosingCollage />
        </div>
      </section>

      <LandingFooter />
    </main>
  )
}
