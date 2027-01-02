"use client";

import "@/app/public-utilities.css";
import * as m from "#paraglide/messages";
import { DocumentNavigationLink } from "./document-navigation-link"
import { LandingLanguageToggle } from "@/components/i18n/language-switcher"
import { ThemeToggle } from "@/components/theme/theme-toggle"

import { DISCORD_INVITE_URL } from "@/lib/discord-invite"
/* eslint-disable @next/next/no-html-link-for-pages -- Product entrances require a new document to unload public tracking. */

import { trackLandingCtaClicked } from "@/lib/analytics"

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import Image from "next/image";
import { ZoneLink } from "@/components/layout/zone-link";
import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useEffect, useRef } from "react";
import { useDocumentAttribute } from "@/hooks/use-document-attribute";
import { GithubOutboundLink } from "@/components/layout/github-outbound-link";
import {
  MARKETING_SITE_LINK_CLASS_NAME,
  MARKETING_SITE_LINK_STYLE,
  MARKETING_SITE_LINKS,
} from "./marketing-site-links";

export function MarketingNav({
  isLoggedIn,
  ctaLabel,
  homeHref = "/",
  revealAfterHero = false,
  collapseLinksOnMobile = false,
  highlightActions = false,
  containerClassName,
  containerTestId,
  sticky = false,
  ariaLabel,
  currentPath,
}: {
  isLoggedIn: boolean;
  ctaLabel?: string;
  homeHref?: string;
  revealAfterHero?: boolean;
  collapseLinksOnMobile?: boolean;
  highlightActions?: boolean;
  containerClassName?: string;
  containerTestId?: string;
  /** Subpages: the same bar, always shown and sticky at the page top, collapsing
   * links into the overflow menu below lg so the bar never wraps. */
  sticky?: boolean;
  ariaLabel?: string;
  currentPath?: string;
}) {
  useDocumentAttribute("data-landing-page", "true", { includeBody: true });
  const [revealed, setRevealed] = useAtom(useCreateAtom(false));
  const [stickyPrefetchReady, setStickyPrefetchReady] = useAtom(useCreateAtom(false));
  const prefetch = (revealAfterHero && !revealed) || (sticky && !stickyPrefetchReady) ? false : undefined;
  const collapseLinks = collapseLinksOnMobile || sticky;
  const navRef = useRef<HTMLElement>(null);
  const mobileMenuRef = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    if (!collapseLinks) return;
    const dismissOutside = (event: PointerEvent) => {
      const menu = mobileMenuRef.current;
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    };
    const dismissEscape = (event: KeyboardEvent) => {
      const menu = mobileMenuRef.current;
      if (event.key !== "Escape" || !menu?.open) return;
      event.preventDefault();
      menu.open = false;
      menu.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    document.addEventListener("keydown", dismissEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      document.removeEventListener("keydown", dismissEscape);
    };
  }, [collapseLinks]);

  useEffect(() => {
    if (!revealAfterHero) return;
    const hero = navRef.current?.closest(".landing")?.querySelector(".hero-section");
    if (!hero) {
      setRevealed(false);
      return;
    }
    if (typeof IntersectionObserver === "function") {
      const observer = new IntersectionObserver(
        ([entry]) => {
          setRevealed(Boolean(entry && !entry.isIntersecting && entry.boundingClientRect.bottom <= 0));
        },
        { threshold: 0 },
      );
      observer.observe(hero);
      return () => observer.disconnect();
    }
    const update = () => setRevealed(hero.getBoundingClientRect().bottom <= 0);
    window.addEventListener("scroll", update, { passive: true });
    return () => window.removeEventListener("scroll", update);
  }, [revealAfterHero, setRevealed]);

  return (
    <nav
      ref={navRef}
      aria-label={ariaLabel}
      data-placement={sticky ? "sticky" : "fixed"}
      onPointerEnter={sticky && !stickyPrefetchReady ? () => setStickyPrefetchReady(true) : undefined}
      onFocusCapture={sticky && !stickyPrefetchReady ? () => setStickyPrefetchReady(true) : undefined}
      className={sticky
        ? "marketing-nav sticky top-0 z-50 visible opacity-100"
        : `marketing-nav fixed top-0 right-0 left-0 z-50 transition-opacity duration-300 ${revealAfterHero && revealed ? "visible opacity-100" : "invisible opacity-0"}`}
      style={{
        backgroundColor: "var(--landing-bg-translucent)",
        backdropFilter: "blur(8px)",
        borderBottom: "1px solid var(--landing-border)",
      }}
    >
      <div
        className={`${containerClassName ?? "mx-auto w-full max-w-5xl px-6"} flex items-center justify-between gap-4 py-2`}
        data-testid={containerTestId}
      >
        <ZoneLink
          zone="main"
          prefetch={prefetch}
          href={homeHref}
          aria-label={m.nav_brand_home_aria()}
          data-slot="brand-logo"
          className="flex min-h-11 shrink-0 items-center gap-1 whitespace-nowrap"
        >
          <Image src="/alook.svg" alt="" width={22} height={22} />
          <span
            className="text-lg tracking-tight"
            style={{
              fontFamily: "var(--font-brand)",
              color: "var(--landing-text)",
              fontWeight: 700,
            }}
          >
            Alook
          </span>
        </ZoneLink>

        <div className="relative flex shrink-0 items-center gap-1.5 sm:gap-2 lg:gap-3">
          {MARKETING_SITE_LINKS.map((link) => {
            const visibility = collapseLinks || link.usesDocumentNavigation ? "hidden lg:block" : "block";
            const className = `${visibility} marketing-site-link ${MARKETING_SITE_LINK_CLASS_NAME}`;
            const current = currentPath === link.href ? "page" : undefined;

            return link.usesDocumentNavigation ? (
              <a key={link.href} href={link.href} aria-current={current} className={className} style={MARKETING_SITE_LINK_STYLE}>{link.label}</a>
            ) : (
              <ZoneLink
                zone="main"
                prefetch={prefetch}
                key={link.href}
                href={link.href}
                aria-current={current}
                className={className}
                style={MARKETING_SITE_LINK_STYLE}
              >
                {link.label}
              </ZoneLink>
            );
          })}
          <GithubOutboundLink
            surface="public_nav"
            target="_blank"
            rel="noopener noreferrer"
            className={`${collapseLinks ? "hidden lg:flex" : "flex"} items-center justify-center p-2 transition-opacity duration-150 hover:opacity-70`}
            aria-label="GitHub"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill={highlightActions ? "var(--landing-accent)" : "var(--landing-text)"}>
              <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
            </svg>
          </GithubOutboundLink>
          <a
            href={DISCORD_INVITE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className={`${collapseLinks ? "hidden lg:flex" : "flex"} items-center justify-center p-2 transition-opacity duration-150 hover:opacity-70`}
            aria-label="Discord"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill={highlightActions ? "var(--landing-accent)" : "var(--landing-text)"}>
              <path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03z" />
            </svg>
          </a>
          <a
            href="https://x.com/alook_ai"
            target="_blank"
            rel="noopener noreferrer"
            className={`${collapseLinks ? "hidden lg:flex" : "flex"} items-center justify-center p-2 transition-opacity duration-150 hover:opacity-70`}
            aria-label={m.nav_social_x_aria()}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill={highlightActions ? "var(--landing-accent)" : "var(--landing-text)"}>
              <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
            </svg>
          </a>
          <div className="flex items-center gap-1.5 sm:gap-2">
            <LandingLanguageToggle
              surface="marketing_nav"
              hidden={revealAfterHero && !revealed}
            />
            <ThemeToggle />
          </div>
          {collapseLinks && (
            <details ref={mobileMenuRef} className="group relative lg:hidden">
              <summary
                data-variant="outline"
                className={cn(buttonVariants({ variant: "outline", size: "icon" }), "cursor-pointer list-none [&::-webkit-details-marker]:hidden")}
                aria-label={m.nav_menu_open_aria()}
              >
                <svg width="17" height="17" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <circle cx="5" cy="12" r="1.7" />
                  <circle cx="12" cy="12" r="1.7" />
                  <circle cx="19" cy="12" r="1.7" />
                </svg>
              </summary>
              <div
                className="absolute right-0 top-full mt-2 min-w-40 rounded-xl border p-2 shadow-lg"
                style={{
                  backgroundColor: "var(--landing-bg)",
                  borderColor: "var(--landing-border)",
                }}
              >
                {MARKETING_SITE_LINKS.map((link) => {
                  const current = currentPath === link.href ? "page" : undefined;
                  return link.usesDocumentNavigation ? (
                    <a key={link.href} href={link.href} aria-current={current} className={`marketing-mobile-site-link block ${MARKETING_SITE_LINK_CLASS_NAME}`} style={MARKETING_SITE_LINK_STYLE}>{link.label}</a>
                  ) : (
                    <ZoneLink
                      zone="main"
                      prefetch={prefetch}
                      key={link.href}
                      href={link.href}
                      aria-current={current}
                      onClick={() => { if (mobileMenuRef.current) mobileMenuRef.current.open = false; }}
                      className={`marketing-mobile-site-link block ${MARKETING_SITE_LINK_CLASS_NAME}`}
                      style={MARKETING_SITE_LINK_STYLE}
                    >
                      {link.label}
                    </ZoneLink>
                  );
                })}
                <GithubOutboundLink surface="public_nav" target="_blank" rel="noopener noreferrer" className="block rounded-lg px-3 py-2 text-sm transition-colors hover:bg-accent active:translate-y-px">GitHub</GithubOutboundLink>
                <a href={DISCORD_INVITE_URL} target="_blank" rel="noopener noreferrer" className="block rounded-lg px-3 py-2 text-sm transition-colors hover:bg-accent active:translate-y-px">Discord</a>
                <a href="https://x.com/alook_ai" target="_blank" rel="noopener noreferrer" className="block rounded-lg px-3 py-2 text-sm transition-colors hover:bg-accent active:translate-y-px">X</a>
              </div>
            </details>
          )}
          {isLoggedIn ? (
            <a
              href="/c/me"
              onClick={() => trackLandingCtaClicked({ cta_name: "public_nav_open_app" })}
              data-variant={highlightActions ? "default" : "outline"}
              className={cn(buttonVariants({ variant: highlightActions ? "default" : "outline", size: "sm" }), "gap-2")}
            >
              {ctaLabel ?? m.nav_app()}
              <svg
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M5 12h14M12 5l7 7-7 7" />
              </svg>
            </a>
          ) : (
            <DocumentNavigationLink
              href="/sign-in"
              onClick={event => trackLandingCtaClicked({ cta_name: "public_nav_get_started" }, event)}
              data-variant={highlightActions ? "default" : "secondary"}
              className={cn(buttonVariants({ variant: highlightActions ? "default" : "secondary", size: "sm" }), "gap-2")}
            >
              {ctaLabel ?? m.common_action_get_started()}
            </DocumentNavigationLink>
          )}
        </div>
      </div>
    </nav>
  );
}
