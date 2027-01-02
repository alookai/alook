import * as m from "#paraglide/messages"
import {
  localizePublicUrl,
  toBcp47LangTag,
  type PublicLocale,
} from "@/lib/i18n/public-routes"
import { ALOOK_SOFTWARE_ID, ALOOK_WEBSITE_ID } from "./entities"

export type JsonLdObject = Readonly<Record<string, unknown>> & {
  readonly "@context": string
}

export function serializeJsonLd(schema: JsonLdObject): string {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new Error("JSON-LD must be a top-level object, not an array or primitive.")
  }
  if (typeof schema["@context"] !== "string" || !schema["@context"].trim()) {
    throw new Error('JSON-LD top-level object must include a non-empty string "@context".')
  }
  return JSON.stringify(schema).replace(/</g, "\\u003c")
}

export function buildBreadcrumbSchema(items: ReadonlyArray<{ name: string; item: string }>) {
  return {
    "@type": "BreadcrumbList",
    itemListElement: items.map((entry, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: entry.name,
      item: entry.item,
    })),
  }
}

export function buildFaqSchema(faqs: ReadonlyArray<{ question: string; answer: string }>) {
  return {
    "@type": "FAQPage",
    mainEntity: faqs.map(({ question, answer }) => ({
      "@type": "Question",
      name: question,
      acceptedAnswer: {
        "@type": "Answer",
        text: answer,
      },
    })),
  }
}

export function buildHomeBreadcrumbItem(locale: PublicLocale = "en"): string {
  return locale === "en" ? "https://alook.ai/" : localizePublicUrl("/", locale)
}

export function buildLocalizedHomeWebPageSchema({
  title,
  description,
  locale,
}: {
  title: string
  description: string
  locale: PublicLocale
}) {
  return serializeJsonLd({
    "@context": "https://schema.org",
    "@type": "WebPage",
    name: title,
    url: localizePublicUrl("/", locale),
    description,
    inLanguage: toBcp47LangTag(locale),
    isPartOf: { "@id": ALOOK_WEBSITE_ID },
    about: { "@id": ALOOK_SOFTWARE_ID },
  })
}

export function buildRootPillarSchema({
  title,
  description,
  path,
  breadcrumbLabel,
  dateModified,
  locale = "en",
}: {
  title: string
  description: string
  path: `/${string}`
  breadcrumbLabel: string
  dateModified: string
  locale?: PublicLocale
}) {
  const url = localizePublicUrl(path, locale)
  return serializeJsonLd({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebPage",
        name: title,
        url,
        description,
        inLanguage: toBcp47LangTag(locale),
        dateModified,
        isPartOf: { "@id": ALOOK_WEBSITE_ID },
        about: { "@id": ALOOK_SOFTWARE_ID },
      },
      buildBreadcrumbSchema([
        { name: m.seo_home_breadcrumb(), item: buildHomeBreadcrumbItem(locale) },
        { name: breadcrumbLabel, item: url },
      ]),
    ],
  })
}
