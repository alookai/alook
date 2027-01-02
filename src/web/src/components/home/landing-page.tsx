"use client"

import { home_closing_description } from "#paraglide/messages/home_closing_description"
import { home_closing_heading_accent } from "#paraglide/messages/home_closing_heading_accent"
import { home_closing_heading_prefix } from "#paraglide/messages/home_closing_heading_prefix"
import { home_closing_kicker } from "#paraglide/messages/home_closing_kicker"
import { home_hero_highlights_aria } from "#paraglide/messages/home_hero_highlights_aria"
import { buttonVariants } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { DocumentNavigationLink } from "./document-navigation-link"

import Image from "next/image"
import { useCallback, useRef, useState, type ReactNode } from "react"
import type { LandingReleasePreview } from "@/lib/changelog-summary"
import { LANDING_HUMAN_AVATARS } from "./landing-human-avatars"
import { GeneratedAvatar } from "@/components/avatar/generated-avatar"
import { HeroSection } from "./hero-section"
import { HeroDownloadCta } from "./hero-download-cta"
import { PaperFlurry } from "./landing-sky"
import { HomepageFaq, LandingFaqSection, type LandingFaqItem } from "./homepage-faq"
import { LandingTestimonials } from "./landing-testimonials"
import { LandingUseCases } from "./landing-use-cases"
import { LandingFeatureGallery } from "./landing-feature-gallery"
import { MarketingNav } from "./marketing-nav"
import { LandingInteractiveDemo } from "./landing-interactive-demo"
import { LandingValueSections } from "./landing-value-sections"
import { LandingFooter } from "./landing-footer"
import { getLandingHeroHeadlineCopy, LANDING_HERO, type LandingValue } from "./landing-content"
import { LandingHeroBackendBadge } from "./landing-hero-backend-badge"
import { HandAccent } from "@/components/brand/hand-accent"
import { GithubOutboundLink } from "@/components/layout/github-outbound-link"
import { LandingLanguageToggle } from "@/components/i18n/language-switcher"
import { ThemeToggle } from "@/components/theme/theme-toggle"
import { LandingClosingCollage } from "./landing-closing-collage"
import { LandingReleaseSection } from "./landing-release-section"
import styles from "./landing-page.module.css"
import { trackLandingCtaClicked } from "@/lib/analytics"
import type { DesktopDownloadSurface, LandingCtaName } from "@/lib/product-analytics-contract"
import { publicTid } from "@/lib/public-testids"
import { useLandingScrollSnap } from "./use-landing-scroll-snap"

const CLOSING_COMPANIONS = [
  { seed: "Maya", className: styles.closingCompanionLeft },
  { seed: "Alli", className: styles.closingCompanionTop },
  { seed: "Gus", className: styles.closingCompanionRight },
] as const

export type LandingPageFaq = {
  faqs: readonly LandingFaqItem[]
  kicker: string
  heading: ReactNode
  description: string
}

export type LandingHeroCtaOverrides = {
  desktopBenefitNote?: string
  desktopDownloadSurface?: DesktopDownloadSurface
  desktopDownloadRef?: string
  webCtaLabel?: string
  webCtaHref?: string
  webCtaName?: LandingCtaName
  wrapCtaRow?: boolean
  expectationNote?: string
}

type LandingPageShellProps = {
  isLoggedIn: boolean
  releasePreview?: LandingReleasePreview
  hero?: {
    headline: ReactNode
    subline: ReactNode
    loggedOutCta: string
    loggedInCta: string
    trustPoints?: readonly string[]
  } & LandingHeroCtaOverrides
  primaryCtaMode?: "app" | "download"
  showOpenSourceTrustLink?: boolean
  demoHeading?: ReactNode
  showUseCases?: boolean
  showTestimonialsAndGallery?: boolean
  valuesBeforeTestimonials?: boolean
  values?: readonly LandingValue[]
  bodySlot?: ReactNode
  faq?: LandingPageFaq
  closing?: {
    kicker: string
    heading: ReactNode
    description: string
  }
}

export function LandingPage({
  isLoggedIn,
  releasePreview,
}: {
  isLoggedIn: boolean
  releasePreview?: LandingReleasePreview
}) {
  return <LandingPageShell isLoggedIn={isLoggedIn} releasePreview={releasePreview} />
}

export function LandingPageShell({
  isLoggedIn,
  releasePreview,
  hero,
  primaryCtaMode = "download",
  showOpenSourceTrustLink = true,
  demoHeading,
  showUseCases = true,
  showTestimonialsAndGallery = true,
  valuesBeforeTestimonials = false,
  values,
  bodySlot,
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
  const { accent: headlineAccent, template: headlineTemplate } = getLandingHeroHeadlineCopy()
  const heroHeadline = hero?.headline ?? (
    <>
      {headlineTemplate.split("\n").map((line, lineIdx) => {
        const isTail = line.includes("\u0002")
        return (
          <span key={lineIdx}>
            {lineIdx > 0 && <>{" "}<br /></>}
            <span className={isTail ? styles.landingHeroTail : styles.landingHeroLead}>
              {line.split(/(\u0001|\u0002)/).map((part, i) =>
                part === "\u0001" ? (
                  <HandAccent key={i} className={styles.landingHeroAccent}>
                    {headlineAccent}
                  </HandAccent>
                ) : part === "\u0002" ? (
                  <LandingHeroBackendBadge key={i} />
                ) : part ? (
                  <span key={i} className={styles.landingHeroHumans}>{part}</span>
                ) : null,
              )}
            </span>
          </span>
        )
      })}
    </>
  )
  const valueSections = <LandingValueSections isLoggedIn={isLoggedIn} values={values} />
  const releaseSection = (
    <LandingReleaseSection
      preview={releasePreview}
      containerClassName={styles.siteContainer}
      isLoggedIn={isLoggedIn}
    />
  )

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
        containerTestId={publicTid.landingHeaderContainer}
      />
      <HeroSection
        onReady={handleHeroReady}
        staticPaper
        desktopSplit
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
        desktopDownloadSurface={hero?.desktopDownloadSurface}
        desktopDownloadRef={hero?.desktopDownloadRef}
        desktopBenefitNote={
          primaryCtaMode === "download"
            ? (hero?.desktopBenefitNote ?? LANDING_HERO.desktopBenefitNote)
            : undefined
        }
        desktopBenefitBadgeClassName={cn(styles.goldBadge, styles.goldBadgeAttached)}
        webCtaLabel={isLoggedIn ? LANDING_HERO.webCtaLoggedIn : (hero?.webCtaLabel ?? LANDING_HERO.webCtaLoggedOut)}
        webCtaHref={hero?.webCtaHref}
        webCtaName={hero?.webCtaName}
        wrapCtaRow={hero?.wrapCtaRow}
        secondaryCta={null}
        ctaFootnote={heroTrustPoints && heroTrustPoints.length > 0 ? (
          <>
            <ul
              aria-label={home_hero_highlights_aria()}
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
                    className={
                      "alook-field-touch relative inline-flex items-center gap-1.5 rounded-xs text-current "
                      + "transition-colors duration-150 hover:text-(--landing-text) hover:underline underline-offset-4 "
                      + "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current"
                    }
                  >
                    <svg
                      className="size-3.5 shrink-0 opacity-80"
                      viewBox="0 0 24 24"
                      fill="currentColor"
                      aria-hidden="true"
                    >
                      <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
                    </svg>
                    <span>{LANDING_HERO.openSourceLink}</span>
                    <span aria-hidden="true" className="text-xs leading-none opacity-70">↗</span>
                  </GithubOutboundLink>
                </li>
              )}
            </ul>
            {hero?.expectationNote ? (
              <p className="mx-auto mt-2 max-w-lg text-xs leading-relaxed text-(--landing-text-muted) lg:mx-0">
                {hero.expectationNote}
              </p>
            ) : null}
          </>
        ) : undefined}
        testId="landing-hero"
        highlightPrimaryCta
        artworkDecoration={<PaperFlurry />}
      />

      {/* Light/dark & language controls pinned to the hero's top-right corner. */}
      <div className={styles.heroThemeToggle}>
        <LandingLanguageToggle surface="landing_hero" />
        <ThemeToggle />
      </div>

      <LandingInteractiveDemo heroReady={heroReady} heading={demoHeading} />

      {showUseCases && <LandingUseCases isLoggedIn={isLoggedIn} />}

      {showTestimonialsAndGallery ? (
        valuesBeforeTestimonials ? (
          <>
            {valueSections}
            <LandingTestimonials />
            {releaseSection}
          </>
        ) : (
          <>
            <LandingTestimonials />
            {releaseSection}
            {valueSections}
          </>
        )
      ) : (
        <>
          {valueSections}
          {releaseSection}
        </>
      )}

      {bodySlot}

      {showTestimonialsAndGallery && <LandingFeatureGallery isLoggedIn={isLoggedIn} />}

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
          <p className={styles.kicker}>{closing?.kicker ?? home_closing_kicker()}</p>
          <h2>
            {closing?.heading ?? (
              <>
                {home_closing_heading_prefix()}
                <HandAccent>{home_closing_heading_accent()}</HandAccent>
              </>
            )}
          </h2>
          <p>{closing?.description ?? home_closing_description()}</p>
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
            {primaryCtaMode === "download" && !isLoggedIn ? (
              <HeroDownloadCta
                surface={hero?.desktopDownloadSurface ?? "closing"}
                downloadRef={hero?.desktopDownloadRef}
                testId="landing-closing-download"
                fallbackLabel={LANDING_HERO.downloadCta}
                benefitBadge={hero?.desktopBenefitNote ?? LANDING_HERO.desktopBenefitNote}
                benefitBadgeClassName={cn(styles.goldBadge, styles.goldBadgeAttached)}
                benefitBadgeTestId="landing-closing-benefit-note"
                wrapperClassName="relative z-2 mt-6"
                className="h-12 min-w-56 px-5 text-base sm:px-7"
              />
            ) : (
              <DocumentNavigationLink
                href={isLoggedIn ? "/c/me" : (hero?.webCtaHref ?? "/sign-in")}
                data-variant="default"
                className={cn(buttonVariants({ size: "lg" }), "relative z-2 h-12 min-w-56 px-8 text-base")}
                data-testid="landing-closing-open"
                onClick={event => trackLandingCtaClicked({
                  cta_name: isLoggedIn ? "closing_open_app" : (hero?.webCtaName ?? "closing_get_started"),
                }, event)}
              >
                {ctaLabel}{" "}
                <span aria-hidden>↗</span>
              </DocumentNavigationLink>
            )}
          </div>
          {primaryCtaMode === "download" && !isLoggedIn && (
            <DocumentNavigationLink
              href={hero?.webCtaHref ?? "/sign-in"}
              data-variant="link"
              className="relative z-2 mt-1 inline-flex min-h-11 items-center gap-1 rounded-lg px-2 text-sm font-medium text-(--landing-text-muted) underline-offset-4 transition-colors duration-150 hover:text-(--landing-text) hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current"
              data-testid="landing-closing-open"
              onClick={event => trackLandingCtaClicked({ cta_name: hero?.webCtaName ?? "closing_get_started" }, event)}
            >
              <span>{hero?.webCtaLabel ?? hero?.loggedOutCta ?? LANDING_HERO.webCtaLoggedOut}</span>
              <span aria-hidden="true" className="text-xs opacity-70">↗</span>
            </DocumentNavigationLink>
          )}
          </div>
          {/* Cut-paper collage around the card (Gus #2408, #2412): the brand's retro objects. */}
          <LandingClosingCollage />
        </div>
      </section>

      <LandingFooter />
    </main>
  )
}
