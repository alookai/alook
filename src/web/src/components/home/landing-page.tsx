"use client"

import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { DocumentNavigationLink } from "./document-navigation-link"

import Image from "next/image"
import Link from "next/link"
import { ArrowRight, ChevronRight } from "lucide-react"
import { useCallback, useRef, useState, type ReactNode } from "react"
import { CHANGELOG_ENTRIES } from "@/lib/changelog"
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
import { GithubOutboundLink } from "@/components/layout/github-outbound-link"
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
  primaryCtaMode?: "app" | "download"
  showOpenSourceTrustLink?: boolean
  afterTestimonials?: ReactNode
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

function formatShortReleaseDate(date: string): string {
  return new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  })
}

function leadReleaseTitle(summary: string): string {
  let depth = 0
  for (let i = 0; i < summary.length; i++) {
    const ch = summary[i]
    if (ch === "(") depth++
    else if (ch === ")" && depth > 0) depth--
    else if (depth === 0 && (summary.startsWith(" + ", i) || summary.startsWith(", ", i))) {
      return summary.slice(0, i).trim()
    }
  }
  return summary.trim()
}

export function LandingPage({ isLoggedIn }: { isLoggedIn: boolean }) {
  const recentReleases = CHANGELOG_ENTRIES.slice(0, 5)
  const releaseSection = recentReleases.length > 0 ? (
    <section
      aria-label="Recently shipped"
      data-testid="landing-release-section"
      className="bg-(--landing-section-bg) py-12"
    >
      <div className={styles.siteContainer}>
        <div
          className="grid gap-6 lg:grid-cols-3"
          style={{ columnGap: "clamp(32px, 5vw, 72px)" }}
        >
          <div className="flex flex-col justify-start">
            <p className="font-mono text-xs text-muted-foreground">Changelog</p>
            <p
              className="mt-2 text-balance text-foreground"
              style={{
                fontWeight: 800,
                fontSize: "clamp(2.75rem, 5vw, 4.75rem)",
                letterSpacing: "-0.035em",
                lineHeight: 0.96,
              }}
            >
              Recently <HandAccent>shipped</HandAccent>
            </p>
          </div>

          <div className="min-w-0 lg:col-span-2">
            <ul className="divide-y divide-border/70 border-y border-border/70">
              {recentReleases.map((entry, index) => {
                const leadTitle = leadReleaseTitle(entry.summary)
                const extraCount = Math.max(0, entry.highlights.length - 1)
                if (index === 0) {
                  return (
                    <li key={entry.version} className="py-6">
                      <div className="flex items-baseline gap-4">
                        <time
                          dateTime={entry.date}
                          className="w-14 shrink-0 font-mono text-xs font-medium text-foreground tabular-nums sm:text-sm"
                        >
                          {formatShortReleaseDate(entry.date)}
                        </time>
                        <div className="flex min-w-0 flex-1 flex-col items-start gap-4 sm:flex-row sm:items-center sm:justify-between">
                          <Link
                            href={`/changelog#${entry.version}`}
                            prefetch={false}
                            data-testid={`landing-release-card-${entry.version}`}
                            className="group min-w-0 flex-1 focus-visible:rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
                          >
                            <span className="inline-flex items-baseline gap-2">
                              <span className="font-mono text-sm font-bold tracking-tight text-foreground tabular-nums sm:text-base">
                                {entry.version}
                              </span>
                              <span className="text-xs font-medium text-primary">Latest</span>
                            </span>
                            <span className="mt-1 block text-base font-semibold leading-snug text-foreground transition-colors duration-150 group-hover:text-primary motion-reduce:transition-none">
                              <span>{leadTitle}</span>
                              {extraCount > 0 ? (
                                <span className="whitespace-nowrap text-sm font-normal text-muted-foreground">
                                  {" "}+{extraCount} more
                                </span>
                              ) : null}
                            </span>
                          </Link>
                          <Link
                            href="/download"
                            prefetch={false}
                            data-variant="default"
                            data-testid="landing-release-featured"
                            className={cn(buttonVariants({ size: "sm" }), "shrink-0 gap-1.5")}
                          >
                            <span>Try latest</span>
                            <ArrowRight className="size-3.5" aria-hidden="true" />
                          </Link>
                        </div>
                      </div>
                    </li>
                  )
                }
                return (
                  <li key={entry.version}>
                    <Link
                      href={`/changelog#${entry.version}`}
                      prefetch={false}
                      data-testid={`landing-release-card-${entry.version}`}
                      className="group flex min-h-11 items-baseline gap-4 py-4 text-sm transition-colors duration-150 focus-visible:rounded-lg focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring motion-reduce:transition-none sm:text-base"
                    >
                      <time
                        dateTime={entry.date}
                        className="w-14 shrink-0 font-mono text-xs text-muted-foreground tabular-nums sm:text-sm"
                      >
                        {formatShortReleaseDate(entry.date)}
                      </time>
                      <span className="min-w-0 flex-1">
                        <span className="line-clamp-2 text-foreground transition-colors duration-150 group-hover:text-primary motion-reduce:transition-none">
                          <span className="font-medium">{leadTitle}</span>
                          {extraCount > 0 ? (
                            <span className="whitespace-nowrap text-muted-foreground">
                              {" "}+{extraCount} more
                            </span>
                          ) : null}
                        </span>
                        <span className="mt-1 block font-mono text-xs text-muted-foreground tabular-nums sm:hidden">
                          {entry.version}
                        </span>
                      </span>
                      <span className="hidden w-16 shrink-0 text-right font-mono text-xs text-muted-foreground tabular-nums sm:inline">
                        {entry.version}
                      </span>
                      <ChevronRight
                        className="size-4 shrink-0 self-center text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-primary motion-reduce:transition-none"
                        aria-hidden="true"
                      />
                    </Link>
                  </li>
                )
              })}
            </ul>
            <Link
              href="/changelog"
              prefetch={false}
              data-testid="landing-release-explore-more"
              className="group mt-6 -ml-3 inline-flex min-h-11 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-primary transition-colors duration-150 hover:bg-accent/50 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring motion-reduce:transition-none"
            >
              <span>Explore more</span>
              <ArrowRight
                className="size-4 transition-transform duration-150 group-hover:translate-x-0.5 motion-reduce:transition-none"
                aria-hidden="true"
              />
            </Link>
          </div>
        </div>
      </div>
    </section>
  ) : null

  return (
    <LandingPageShell
      isLoggedIn={isLoggedIn}
      primaryCtaMode="download"
      showOpenSourceTrustLink
      secondaryCta={null}
      afterTestimonials={releaseSection}
    />
  )
}

export function LandingPageShell({
  isLoggedIn,
  hero,
  secondaryCta,
  primaryCtaMode = "app",
  showOpenSourceTrustLink = false,
  afterTestimonials,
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
        primaryCtaMode={primaryCtaMode}
        primaryCtaLabel={primaryCtaMode === "download" ? LANDING_HERO.downloadCta : ctaLabel}
        webCtaLabel={isLoggedIn ? LANDING_HERO.webCtaLoggedIn : LANDING_HERO.webCtaLoggedOut}
        secondaryCta={secondaryCta}
        ctaFootnote={heroTrustPoints && heroTrustPoints.length > 0 ? (
          <ul
            aria-label="Key highlights"
            className="mt-1 flex flex-wrap items-center justify-center gap-x-3.5 gap-y-1.5 lg:justify-start"
          >
            {heroTrustPoints.map((point) => (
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
            {showOpenSourceTrustLink && (
              <li className="inline-flex items-center whitespace-nowrap">
                <GithubOutboundLink
                  surface="landing"
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="hero-open-source-link"
                  className="inline-flex items-center gap-1.5 rounded-xs text-current transition-colors duration-150 hover:text-(--landing-text) hover:underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current"
                >
                  <svg className="size-3.5 shrink-0 opacity-80" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
                  </svg>
                  <span>{LANDING_HERO.openSourceLink}</span>
                  <span aria-hidden="true" className="text-xs leading-none opacity-70">↗</span>
                </GithubOutboundLink>
              </li>
            )}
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
          {afterTestimonials}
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
        <div data-slot="landing-closing" className={styles.closingCta}>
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
