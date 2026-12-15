"use client"

import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { DocumentNavigationLink } from "./document-navigation-link"

import Image from "next/image"
import { useCallback, useRef, useState, type ReactNode } from "react"
import { LANDING_HUMAN_AVATARS } from "./landing-human-avatars"
import { GeneratedAvatar } from "@/components/avatar/generated-avatar"
import { HeroSection, type HeroSecondaryCta } from "./hero-section"
import { PaperFlurry } from "./landing-sky"
import { HomepageFaq, LandingFaqSection, type LandingFaqItem } from "./homepage-faq"
import { LandingTestimonials } from "./landing-testimonials"
import type { LandingTestimonial } from "./landing-testimonials-data"
import { LandingUseCases } from "./landing-use-cases"
import { LandingFeatureGallery } from "./landing-feature-gallery"
import { MarketingNav } from "./marketing-nav"
import { LandingInteractiveDemo } from "./landing-interactive-demo"
import { LandingValueSections } from "./landing-value-sections"
import { LandingFooter } from "./landing-footer"
import { LANDING_HERO, type LandingValue } from "./landing-content"
import { LandingHeroBackendBadge } from "./landing-hero-backend-badge"
import { HandAccent } from "@/components/brand/hand-accent"
import { ThemeToggle } from "@/components/theme/theme-toggle"
import { LandingClosingCollage } from "./landing-closing-collage"
import styles from "./landing-page.module.css"
import { trackLandingCtaClicked } from "@/lib/analytics"
import { tid } from "@/lib/community/testids"
import { useLandingScrollSnap } from "./use-landing-scroll-snap"

const CLOSING_COMPANIONS = [
  { seed: "Maya", className: styles.closingCompanionLeft },
  { seed: "Alli", className: styles.closingCompanionTop },
  { seed: "Gus", className: styles.closingCompanionRight },
] as const

type LandingPageShellProps = {
  isLoggedIn: boolean
  hero?: {
    headline: ReactNode
    subline: ReactNode
    loggedOutCta: string
    loggedInCta: string
    trustPoints?: readonly string[]
  }
  secondaryCta: HeroSecondaryCta | null
  demoHeading?: ReactNode
  showUseCases?: boolean
  valuesBeforeTestimonials?: boolean
  values?: readonly LandingValue[]
  testimonials?: readonly LandingTestimonial[]
  faq?: {
    faqs: readonly LandingFaqItem[]
    kicker: string
    heading: ReactNode
    description: string
  }
  closing?: {
    kicker: string
    heading: ReactNode
    description: string
  }
}

export function LandingPage({ isLoggedIn }: { isLoggedIn: boolean }) {
  return (
    <LandingPageShell
      isLoggedIn={isLoggedIn}
      secondaryCta={{ kind: "github", label: LANDING_HERO.secondaryCta }}
    />
  )
}

export function LandingPageShell({
  isLoggedIn,
  hero,
  secondaryCta,
  demoHeading,
  showUseCases = true,
  valuesBeforeTestimonials = false,
  values,
  testimonials,
  faq,
  closing,
}: LandingPageShellProps) {
  const page = useRef<HTMLElement>(null)
  useLandingScrollSnap(page)
  const [heroReady, setHeroReady] = useState(false)
  const handleHeroReady = useCallback(() => setHeroReady(true), [])
  const loggedOutCta = hero?.loggedOutCta ?? LANDING_HERO.loggedOutCta
  const loggedInCta = hero?.loggedInCta ?? LANDING_HERO.loggedInCta
  const ctaLabel = isLoggedIn ? loggedInCta : loggedOutCta
  const heroTrustPoints = hero ? hero.trustPoints : LANDING_HERO.trustPoints
  const heroHeadline = hero?.headline ?? (
    <>
      <span className={styles.landingHeroLead}>
        <HandAccent className={styles.landingHeroAccent}>{LANDING_HERO.headlineAccent}</HandAccent>{" "}
        <span className={styles.landingHeroHumans}>{LANDING_HERO.headlineLead}</span>
      </span>{" "}
      <br />
      <span className={styles.landingHeroTail}>
        {LANDING_HERO.headlineConnector}{" "}
        <LandingHeroBackendBadge />
      </span>
    </>
  )
  const valueSections = <LandingValueSections isLoggedIn={isLoggedIn} values={values} />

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
        headline={heroHeadline}
        subline={hero ? hero.subline : LANDING_HERO.subline}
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
        primaryCtaLabel={ctaLabel}
        secondaryCta={secondaryCta}
        ctaFootnote={heroTrustPoints && heroTrustPoints.length > 0 ? (
          <ul
            aria-label="Key highlights"
            className="mt-1 flex flex-wrap items-center justify-center gap-x-4 gap-y-1.5 lg:justify-start"
          >
            {heroTrustPoints.map((point) => (
              <li key={point} className="inline-flex items-center gap-1.5">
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

      {/* Light/dark switch pinned to the hero's bottom-left (Gus #2470). */}
      <div className={styles.heroThemeToggle}>
        <ThemeToggle />
      </div>

      <LandingInteractiveDemo heroReady={heroReady} heading={demoHeading} />

      {showUseCases && <LandingUseCases isLoggedIn={isLoggedIn} />}

      {valuesBeforeTestimonials ? (
        <>
          {valueSections}
          <LandingTestimonials testimonials={testimonials} />
        </>
      ) : (
        <>
          <LandingTestimonials testimonials={testimonials} />
          {valueSections}
        </>
      )}

      <LandingFeatureGallery isLoggedIn={isLoggedIn} />

      {faq ? (
        <LandingFaqSection
          faqs={faq.faqs}
          kicker={faq.kicker}
          heading={faq.heading}
          description={faq.description}
        />
      ) : (
        <HomepageFaq />
      )}

      <section className={styles.closingSection} data-testid="landing-closing">
        <div data-slot="landing-closing" className={styles.closingCta} data-landing-scroll-anchor>
          <div className={styles.closingCopy}>
          <p className={styles.kicker}>{closing?.kicker ?? "Ready to share"}</p>
          <h2>{closing?.heading ?? <>Bring your team into the <HandAccent>conversation</HandAccent></>}</h2>
          <p>{closing?.description ?? "Connect your agent and invite a teammate."}</p>
          <div className={styles.closingGathering} data-testid="landing-closing-companions">
            {CLOSING_COMPANIONS.map((companion) => (
              <span
                key={companion.seed}
                className={`${styles.closingCompanion} ${companion.className}`}
                aria-hidden="true"
              >
                {companion.seed === "Gus" ? (
                  <Image src={LANDING_HUMAN_AVATARS.gus} alt="" width={58} height={58} className={styles.closingAvatar} />
                ) : (
                  <GeneratedAvatar seed={companion.seed} size="100%" className={styles.closingAvatar} />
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
          {/* Cut-paper collage around the card (Gus #2408, #2412): the brand's retro objects. */}
          <LandingClosingCollage />
        </div>
      </section>

      <LandingFooter />
    </main>
  )
}
