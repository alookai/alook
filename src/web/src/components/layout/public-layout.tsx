import { DISCORD_INVITE_URL } from "@/lib/discord-invite"
import Link from "next/link";
import Image from "next/image";
import { community_bots_privacy_heading } from "#paraglide/messages/community_bots_privacy_heading";
import { nav_blog } from "#paraglide/messages/nav_blog";
import { nav_terms } from "#paraglide/messages/nav_terms";
import { nav_use_cases } from "#paraglide/messages/nav_use_cases";
import * as m from "#paraglide/messages";
import { getLocale } from "#paraglide/runtime";
import { BRAND_COPYRIGHT_YEAR, BRAND_SLOGAN } from "@/lib/brand-copy";
import {
  isCrossLocaleNavigation,
  localizePublicPath,
  type PublicLocale,
} from "@/lib/i18n/public-routes";
import { GithubOutboundLink } from "@/components/layout/github-outbound-link";

const footerLinks: ReadonlyArray<{
  href: string;
  label: string | (() => string);
  external?: boolean;
}> = [
  { href: "/usecases", label: nav_use_cases },
  { href: "/blog", label: nav_blog },
  { href: "/llms.txt", label: "llms.txt" },
  { href: "https://github.com/alookai/alook", label: "GitHub", external: true },
  { href: DISCORD_INVITE_URL, label: "Discord", external: true },
  { href: "https://x.com/alook_ai", label: "X", external: true },
  { href: "/privacy", label: community_bots_privacy_heading },
  { href: "/terms", label: nav_terms },
  { href: "/dpa", label: "DPA" },
];

export type PublicZone = "main" | "blog";

export function isCrossZoneNavigation(href: string, zone: PublicZone): boolean {
  if (!href.startsWith("/")) return false;
  const blogOwned = href.startsWith("/blog") || href.startsWith("/og/blog") || href.startsWith("/guides") || href.startsWith("/tutorials") || href.startsWith("/usecases");
  return zone === "main" ? blogOwned : !blogOwned;
}

function resolveMainZoneLocale(explicitLocale?: PublicLocale): PublicLocale {
  if (explicitLocale) return explicitLocale;
  const active = getLocale();
  return active === "zh-CN" || active === "zh-TW" || active === "ja" || active === "ko"
    ? active
    : "en";
}

export function ZoneLink({
  href,
  zone,
  locale,
  prefetch,
  className,
  children,
  ...props
}: React.ComponentPropsWithoutRef<"a"> & {
  href: string;
  zone: PublicZone;
  locale?: PublicLocale;
  prefetch?: boolean;
}) {
  const currentLocale: PublicLocale = zone === "main" ? resolveMainZoneLocale(locale) : "en";
  const resolvedHref = zone === "main" ? localizePublicPath(href, currentLocale) : href;
  const useDocumentNav =
    isCrossZoneNavigation(resolvedHref, zone)
    || (zone === "main" && isCrossLocaleNavigation(resolvedHref, currentLocale));
  return useDocumentNav ? (
    <a {...props} href={resolvedHref} className={className}>{children}</a>
  ) : (
    <Link {...props} href={resolvedHref} prefetch={prefetch} className={className}>{children}</Link>
  );
}

export function PublicLayout({
  zone = "main",
  maxWidth = "5xl",
  breadcrumb,
  breadcrumbHref,
  leftSlot,
  centerSlot,
  rightSlot,
  footer = "none",
  mainClassName,
  navClassName,
  children,
}: {
  zone?: PublicZone;
  maxWidth?: "4xl" | "5xl";
  breadcrumb?: string;
  breadcrumbHref?: string;
  leftSlot?: React.ReactNode;
  centerSlot?: React.ReactNode;
  rightSlot?: React.ReactNode;
  footer?: "simple" | "rich" | "none" | React.ReactElement;
  mainClassName?: string;
  navClassName?: string;
  children: React.ReactNode;
}) {
  const maxWClass = maxWidth === "4xl" ? "max-w-4xl" : "max-w-5xl";

  return (
    <div className="min-h-dvh flex flex-col bg-background text-foreground">
      <nav className="sticky top-0 z-50 bg-background/90 backdrop-blur-sm border-b border-border/40">
        <div className={`mx-auto flex items-center justify-between py-2 ${navClassName ?? "max-w-5xl px-6"}`}>
          {leftSlot ? (
            <div className="flex items-center gap-2">{leftSlot}</div>
          ) : (
            <div className="flex items-center gap-2">
              <ZoneLink href="/" zone={zone} className="flex items-center gap-1">
                <Image src="/alook.svg" alt="Alook" width={22} height={22} />
                <span
                  className="text-lg tracking-tight font-bold"
                  style={{ fontFamily: "var(--font-brand)" }}
                >
                  Alook
                </span>
              </ZoneLink>
              {breadcrumb && (
                <>
                  <span className="text-muted-foreground/50 text-sm">/</span>
                  <ZoneLink
                    href={breadcrumbHref ?? `/${breadcrumb.toLowerCase()}`}
                    zone={zone}
                    className="text-sm font-medium text-foreground hover:text-muted-foreground transition-colors"
                  >
                    {breadcrumb}
                  </ZoneLink>
                </>
              )}
            </div>
          )}
          {centerSlot && <div className="flex items-center gap-3">{centerSlot}</div>}
          {rightSlot && <div className="flex items-center gap-3">{rightSlot}</div>}
        </div>
      </nav>

      <main className={mainClassName ? `flex-1 ${mainClassName}` : "flex-1"}>{children}</main>

      {typeof footer !== "string" && footer}

      {footer === "simple" && (
        <footer className="border-t border-border px-6 py-12">
          <div className={`mx-auto flex ${maxWClass} items-center justify-center`}>
            <span className="text-2xs font-mono text-muted-foreground">
              {m.home_footer_copyright({ year: BRAND_COPYRIGHT_YEAR })}
            </span>
          </div>
        </footer>
      )}

      {footer === "rich" && (
        <footer className="border-t border-border px-6 py-12">
          <div className={`mx-auto flex ${maxWClass} flex-col items-center justify-between gap-6 sm:flex-row`}>
            <div className="flex items-center gap-4">
              <ZoneLink href="/" zone={zone} className="flex items-center gap-1">
                <Image src="/alook.svg" alt="Alook" width={20} height={20} />
                <span
                  className="text-lg tracking-tight font-bold"
                  style={{ fontFamily: "var(--font-brand)" }}
                >
                  Alook
                </span>
              </ZoneLink>
              <span className="text-2xs font-mono text-muted-foreground">
                {BRAND_SLOGAN}
              </span>
            </div>

            <nav
              className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2"
              aria-label={m.nav_footer_aria()}
            >
              {footerLinks.map((link) => {
                const label = typeof link.label === "function" ? link.label() : link.label;
                return link.href === "https://github.com/alookai/alook" ? (
                  <GithubOutboundLink
                    key={link.href}
                    surface="public_footer"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-mono text-muted-foreground transition-opacity hover:opacity-70"
                  >
                    {label}
                  </GithubOutboundLink>
                ) : link.external ? (
                  <a
                    key={link.href}
                    href={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-mono text-muted-foreground transition-opacity hover:opacity-70"
                  >
                    {label}
                  </a>
                ) : (
                  <ZoneLink
                    key={link.href}
                    href={link.href}
                    zone={zone}
                    className="text-xs font-mono text-muted-foreground transition-opacity hover:opacity-70"
                  >
                    {label}
                  </ZoneLink>
                );
              })}
            </nav>

            <span className="text-2xs font-mono text-muted-foreground">
              {m.home_footer_copyright({ year: BRAND_COPYRIGHT_YEAR })}
            </span>
          </div>
        </footer>
      )}
    </div>
  );
}
