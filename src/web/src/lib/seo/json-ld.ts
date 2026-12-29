import * as m from "#paraglide/messages"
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

export function buildRootPillarSchema({
  title,
  description,
  path,
  breadcrumbLabel,
  dateModified,
}: {
  title: string
  description: string
  path: `/${string}`
  breadcrumbLabel: string
  dateModified: string
}) {
  const url = `https://alook.ai${path}`
  return serializeJsonLd({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebPage",
        name: title,
        url,
        description,
        dateModified,
        isPartOf: { "@id": ALOOK_WEBSITE_ID },
        about: { "@id": ALOOK_SOFTWARE_ID },
      },
      buildBreadcrumbSchema([
        { name: m.seo_home_breadcrumb(), item: "https://alook.ai/" },
        { name: breadcrumbLabel, item: url },
      ]),
    ],
  })
}
