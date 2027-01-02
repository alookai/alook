"use client";

import * as m from "#paraglide/messages";
import { DocumentNavigationLink } from "./document-navigation-link"

import { DISCORD_INVITE_URL } from "@/lib/discord-invite"
/* eslint-disable @next/next/no-html-link-for-pages -- Product entrances require a new document to unload public tracking. */

import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { Globe } from "lucide-react";
import { ZoneLink } from "@/components/layout/zone-link";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { TypewriterVisual } from "@/components/brand/typewriter-visual";
import { trackLandingCtaClicked } from "@/lib/analytics";
import type { DesktopDownloadSurface, LandingCtaName } from "@/lib/product-analytics-contract";
import { GithubOutboundLink } from "@/components/layout/github-outbound-link";
import { HeroDownloadCta } from "./hero-download-cta";
import { AnimatedAlookLogo } from "@/components/brand/animated-alook-logo";
import { useLandingMotionPlayback } from "./use-landing-motion-playback";

export type HeroSecondaryCta = { href: string; label: string; kind?: "link" };

function isBlockingHeroImage(image: HTMLImageElement, root: HTMLElement): boolean {
  if (image.complete) return false;
  if (image.loading === "lazy" || image.getAttribute("loading")?.toLowerCase() === "lazy") {
    return false;
  }
  for (let node: HTMLElement | null = image; node; node = node === root ? null : node.parentElement) {
    if (node.hidden || window.getComputedStyle(node).display === "none") {
      return false;
    }
  }
  return true;
}

export function HeroSection({
  isLoggedIn,
  kicker,
  headline = m.home_hero_default_headline(),
  subline,
  showCommunityLinks = true,
  primaryCtaMode = "app",
  primaryCtaLabel,
  desktopDownloadSurface = "hero",
  desktopDownloadRef,
  webCtaLabel,
  webCtaHref = "/sign-in",
  webCtaName = "get_started",
  wrapCtaRow = false,
  secondaryCta,
  desktopBenefitNote,
  desktopBenefitBadgeClassName,
  ctaFootnote,
  headlineClassName,
  headlineStyle,
  typewriterClassName,
  typewriterInteraction,
  typewriterPaperHref,
  staticPaper = false,
  largeCtas = false,
  highlightPrimaryCta = false,
  showMobileDesktopHint = true,
  testId,
  backgroundDecoration,
  artworkDecoration,
  desktopSplit = false,
  onReady,
}: {
  isLoggedIn: boolean;
  kicker?: string;
  headline?: ReactNode;
  subline?: ReactNode;
  showCommunityLinks?: boolean;
  primaryCtaMode?: "app" | "download";
  primaryCtaLabel?: string;
  desktopDownloadSurface?: DesktopDownloadSurface;
  desktopDownloadRef?: string;
  webCtaLabel?: string;
  webCtaHref?: string;
  webCtaName?: LandingCtaName;
  wrapCtaRow?: boolean;
  secondaryCta?: HeroSecondaryCta | null;
  desktopBenefitNote?: ReactNode;
  desktopBenefitBadgeClassName?: string;
  ctaFootnote?: ReactNode;
  headlineClassName?: string;
  headlineStyle?: CSSProperties;
  typewriterClassName?: string;
  typewriterInteraction?: "pointer" | "hover";
  typewriterPaperHref?: string;
  staticPaper?: boolean;
  largeCtas?: boolean;
  highlightPrimaryCta?: boolean;
  showMobileDesktopHint?: boolean;
  testId?: string;
  backgroundDecoration?: ReactNode;

  artworkDecoration?: ReactNode;
  desktopSplit?: boolean;
  onReady?: () => void;
}) {
  const [paperSettled, setPaperSettled] = useState(false);
  const [primaryCtaHovered, setPrimaryCtaHovered] = useState(false);
  const handlePaperSettled = useCallback(() => setPaperSettled(true), []);
  const { targetRef: heroRef, shouldReset: heroOffscreen } = useLandingMotionPlayback<HTMLElement>("playing");
  useEffect(() => {
    const root = heroRef.current;
    if (!onReady || !paperSettled || !root) return;
    const pending = new Set(
      Array.from(root.querySelectorAll("img")).filter((image) => isBlockingHeroImage(image, root)),
    );
    const images = [...pending];
    const finish = (event: Event) => {
      if (!pending.delete(event.currentTarget as HTMLImageElement)) return;
      if (pending.size === 0) onReady();
    };
    for (const image of images) {
      image.addEventListener("load", finish, { once: true });
      image.addEventListener("error", finish, { once: true });
    }
    if (pending.size === 0) onReady();
    return () => {
      for (const image of images) {
        image.removeEventListener("load", finish);
        image.removeEventListener("error", finish);
      }
    };
  }, [heroRef, onReady, paperSettled]);
  const ctaSizingClassName = largeCtas
    ? "h-11 whitespace-nowrap px-4 text-[clamp(0.875rem,3vw,1rem)] sm:px-7"
    : "px-5";
  const primaryHoverHandlers = typewriterInteraction === "hover"
    ? {
        onMouseEnter: () => setPrimaryCtaHovered(true),
        onMouseLeave: () => setPrimaryCtaHovered(false),
      }
    : undefined;
  const appButtonVariant = highlightPrimaryCta ? "default" : "secondary";
  const appEntranceVariant = primaryCtaMode === "download" ? "link" : appButtonVariant;
  const appEntranceLabel = primaryCtaMode === "download"
    ? (webCtaLabel ?? (isLoggedIn ? m.home_hero_web_cta_logged_in() : m.home_hero_web_cta_logged_out()))
    : (primaryCtaLabel ?? (isLoggedIn ? m.home_hero_open_app() : m.common_action_get_started()));
  const appEntranceIcon = primaryCtaMode === "download" ? (
    <Globe className="size-3.5 shrink-0" aria-hidden="true" />
  ) : (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
      <polyline points="10 17 15 12 10 7" />
      <line x1="15" y1="12" x2="3" y2="12" />
    </svg>
  );
  const appEntranceClassName = primaryCtaMode === "download"
    ? "inline-flex h-11 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-(--landing-text-muted) underline-offset-4 transition-colors duration-150 hover:text-(--landing-text) hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current whitespace-nowrap"
    : cn(buttonVariants({ variant: appButtonVariant, size: "lg" }), ctaSizingClassName);
  const appEntranceCta = isLoggedIn ? (
    <a
      href="/c/me"
      {...(primaryCtaMode === "app" ? primaryHoverHandlers : undefined)}
      onClick={() => trackLandingCtaClicked({ cta_name: "open_app" })}
      data-variant={appEntranceVariant}
      data-testid={primaryCtaMode === "download" ? "hero-web-cta" : undefined}
      className={appEntranceClassName}
    >
      {appEntranceIcon}
      <span className="leading-none">{appEntranceLabel}</span>
      {primaryCtaMode === "download" && <span aria-hidden="true" className="text-xs leading-none opacity-70">↗</span>}
    </a>
  ) : (
    <DocumentNavigationLink
      href={webCtaHref}
      {...(primaryCtaMode === "app" ? primaryHoverHandlers : undefined)}
      onClick={event => trackLandingCtaClicked({ cta_name: webCtaName }, event)}
      data-variant={appEntranceVariant}
      data-testid={primaryCtaMode === "download" ? "hero-web-cta" : undefined}
      className={appEntranceClassName}
    >
      {appEntranceIcon}
      <span className="leading-none">{appEntranceLabel}</span>
      {primaryCtaMode === "download" && <span aria-hidden="true" className="text-xs leading-none opacity-70">↗</span>}
    </DocumentNavigationLink>
  );

  return (
    <section
      ref={heroRef}
      data-testid={testId}
      data-hero-motion-paused={heroOffscreen ? "true" : undefined}
      className={`hero-section relative flex h-screen items-center justify-center overflow-hidden${desktopSplit ? " hero-section-split" : ""}`}
      style={{ backgroundColor: "var(--landing-bg)" }}
    >
      {/* Paper noise */}
      <div
        className="pointer-events-none absolute inset-0 opacity-[0.03]"
        style={{
          backgroundImage: `url("data:image/svg+xml,%3Csvg viewBox='0 0 256 256' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.9' numOctaves='4' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)' opacity='0.06'/%3E%3C/svg%3E")`,
          backgroundRepeat: "repeat",
          backgroundSize: "256px 256px",
        }}
      />

      {backgroundDecoration}

      <div className="hero-content relative z-10 mx-auto flex w-full max-w-4xl flex-col items-center px-4 sm:px-6 py-8 max-h-full">
        {/* Brand */}
        <ZoneLink
          zone="main"
          href="/"
          prefetch={false}
          aria-label={m.nav_brand_home_aria()}
          className="hero-brand mb-6 flex min-h-11 shrink-0 items-center gap-2 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-current"
        >
          <AnimatedAlookLogo className="size-8" />
          <span
            className="text-2xl tracking-tight"
            style={{
              fontFamily: "var(--font-brand)",
              color: "var(--tn-blue, #3d67a8)",
              fontWeight: 700,
            }}
          >
            Alook
          </span>
        </ZoneLink>

        {/* Scalable content zone — all content scales together on short viewports */}
        <div className="typewriter-wrapper flex w-full shrink min-h-0 flex-col items-center" style={{ height: "clamp(192px, calc(100vh - 200px), 750px)" }}>
        <div className="hero-scalable flex w-full flex-1 min-h-0 flex-col items-center">

        {/* Typewriter + Slogan wrapper */}
        <div className="hero-stage relative w-full shrink min-h-0 flex-1">
          {/* Slogan — positioned at top of typewriter area */}
          <div className="hero-intro absolute top-0 left-0 right-0 z-10 flex flex-col items-center pt-2">
            {kicker && (
              <p
                className="mb-2 text-center text-xs tracking-normal"
                style={{ fontFamily: "var(--font-mono)", color: "var(--landing-text-muted)" }}
              >
                {kicker}
              </p>
            )}
            <h1
              className={`mb-1 px-2 text-center leading-[1.2] ${headlineClassName ?? ""}`}
              style={{
                fontFamily: "var(--font-heading)",
                color: "var(--landing-text)",
                fontSize: "clamp(26px, 4vw, 44px)",
                letterSpacing: "-0.01em",
                ...headlineStyle,
              }}
            >
              {headline}
            </h1>
            {subline !== null && (
              <p
                className="block max-w-lg px-2 text-center text-sm leading-relaxed sm:text-base"
                style={{
                  fontFamily: "var(--font-heading)",
                  color: "var(--landing-text-muted)",
                  fontSize: "var(--hero-subline-size, clamp(15px, 3.6vw, 20px))",
                }}
              >
                {subline === undefined ? m.home_hero_default_subline() : subline}
              </p>
            )}
          </div>

          {/* Full Typewriter */}
          <div data-static-paper={staticPaper || undefined} className={`hero-artwork absolute inset-0 ${typewriterClassName ?? ""}`}>
            <TypewriterVisual
              interaction={typewriterInteraction}
              paperHref={typewriterPaperHref}
              frontFacing={primaryCtaHovered}
              onPaperSettled={onReady ? handlePaperSettled : undefined}
              animateEntrance={!staticPaper}
              entranceDelay={1.2}
              blobScale={0.88}
              className="absolute! inset-0"
            />
            {artworkDecoration}
          </div>
        </div>

        {/* Community links */}
        {showCommunityLinks && <div className="hero-providers mt-4 shrink-0 flex items-center justify-center gap-4">
          <GithubOutboundLink
            surface="landing"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-center p-2 transition-opacity hover:opacity-70"
            style={{ color: "var(--landing-text)" }}
            aria-label="GitHub"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
            </svg>
          </GithubOutboundLink>
          <a
            href={DISCORD_INVITE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-center p-2 transition-opacity hover:opacity-70"
            style={{ color: "var(--landing-text)" }}
            aria-label="Discord"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03z" />
            </svg>
          </a>
          <a
            href="https://x.com/alook_ai"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center justify-center p-2 transition-opacity hover:opacity-70"
            style={{ color: "var(--landing-text)" }}
            aria-label={m.nav_social_x_aria()}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
              <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
            </svg>
          </a>
        </div>}

        {/* CTA */}
        <div className="hero-ctas mt-8 shrink-0 flex flex-wrap items-center justify-center gap-3">
          {primaryCtaMode === "download" ? (
            <div
              className="hero-cta-row flex items-center justify-center gap-2 sm:gap-3"
              data-wrap-cta={!isLoggedIn && wrapCtaRow ? "true" : undefined}
            >
              <HeroDownloadCta
                surface={desktopDownloadSurface}
                downloadRef={desktopDownloadRef}
                fallbackLabel={primaryCtaLabel ?? m.home_hero_download_cta()}
                highlight={highlightPrimaryCta}
                benefitBadge={desktopBenefitNote}
                benefitBadgeClassName={desktopBenefitBadgeClassName}
                benefitBadgeTestId="hero-desktop-benefit-note"
                className={ctaSizingClassName}
                {...primaryHoverHandlers}
              />
              {appEntranceCta}
            </div>
          ) : (
            <>
              {appEntranceCta}
              {secondaryCta !== null && (
                <DocumentNavigationLink
                  href={secondaryCta?.href ?? "/usecases"}
                  data-variant="outline"
                  className={cn(buttonVariants({ variant: "outline", size: "lg" }), ctaSizingClassName)}
                >
                  {secondaryCta?.label ?? m.nav_use_cases()}
                </DocumentNavigationLink>
              )}
            </>
          )}
          {ctaFootnote && (
            <div
              className={`basis-full px-2 text-center text-xs leading-relaxed ${desktopSplit ? "lg:px-0 lg:text-left" : ""}`}
              style={{ color: "var(--landing-text-muted)" }}
            >
              {ctaFootnote}
            </div>
          )}
        </div>

        </div>{/* end hero-scalable */}
        </div>{/* end typewriter-wrapper */}

        {showMobileDesktopHint && <p
          className="mt-4 shrink-0 sm:hidden text-center text-xs"
          style={{
            fontFamily: "var(--font-mono)",
            color: "var(--landing-text-muted)",
          }}
        >
          {m.home_hero_desktop_hint()}
        </p>}
      </div>
    </section>
  );
}
