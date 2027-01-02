import Link from "next/link";
import { getLocale } from "#paraglide/runtime";
import {
  isCrossLocaleNavigation,
  localizePublicPath,
  type PublicLocale,
} from "@/lib/i18n/public-routes";

export type PublicZone = "main" | "blog";

export function isCrossZoneNavigation(href: string, zone: PublicZone): boolean {
  if (!href.startsWith("/")) return false;
  const blogOwned =
    href.startsWith("/blog")
    || href.startsWith("/og/blog")
    || href.startsWith("/guides")
    || href.startsWith("/tutorials")
    || href.startsWith("/usecases");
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
