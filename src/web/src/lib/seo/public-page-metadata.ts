import type { Metadata } from "next";
import * as m from "#paraglide/messages";
import {
  buildWave1HreflangAlternates,
  isLocalizedWave1Path,
  localizePublicUrl,
  toOgAlternateLocales,
  toOgLocale,
  type PublicLocale,
} from "@/lib/i18n/public-routes";
import { SITE_OG_IMAGE, SITE_OG_IMAGE_URL, SITE_URL } from "./site-metadata";

type PublicPageMetadata = {
  title: string;
  description: string;
  path: `/${string}`;
  alternateTypes?: NonNullable<Metadata["alternates"]>["types"];
  locale?: PublicLocale;
  localized?: boolean;
};

export function buildPublicPageMetadata({
  title,
  description,
  path,
  alternateTypes,
  locale = "en",
  localized,
}: PublicPageMetadata): Metadata {
  const isLocalizedRoute = localized ?? isLocalizedWave1Path(path);
  const effectiveLocale: PublicLocale = isLocalizedRoute ? locale : "en";
  const url = localizePublicUrl(path, effectiveLocale, SITE_URL);

  return {
    title: { absolute: title },
    description,
    alternates: {
      canonical: url,
      ...(isLocalizedRoute
        ? { languages: buildWave1HreflangAlternates(path, SITE_URL) }
        : {}),
      types: {
        "text/markdown": "/llms.txt",
        ...alternateTypes,
      },
    },
    openGraph: {
      type: "website",
      siteName: m.brand_name(),
      title,
      description,
      url,
      ...(isLocalizedRoute
        ? {
            locale: toOgLocale(effectiveLocale),
            alternateLocale: toOgAlternateLocales(effectiveLocale),
          }
        : {}),
      images: [SITE_OG_IMAGE],
    },
    twitter: {
      card: "summary_large_image",
      site: "@alook_ai",
      title,
      description,
      images: [SITE_OG_IMAGE_URL],
    },
  };
}
