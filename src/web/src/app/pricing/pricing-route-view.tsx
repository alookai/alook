import type { Metadata } from "next"
import * as m from "#paraglide/messages"
import {
  localizePublicUrl,
  toBcp47LangTag,
  type PublicLocale,
} from "@/lib/i18n/public-routes"
import {
  buildBreadcrumbSchema,
  buildFaqSchema,
  buildHomeBreadcrumbItem,
  serializeJsonLd,
} from "@/lib/seo/json-ld"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import PricingClient from "./pricing-client"
import { PRICING_FAQS } from "./pricing-faqs"

export function buildPricingMetadata(locale: PublicLocale = "en"): Metadata {
  return buildPublicPageMetadata({
    title: m.pricing_meta_title(),
    description: m.pricing_meta_description(),
    path: "/pricing",
    locale,
    alternateTypes: { "text/markdown": "/pricing.md" },
  })
}

export function PricingRouteView({ locale = "en" }: { locale?: PublicLocale } = {}) {
  const pricingUrl = localizePublicUrl("/pricing", locale)
  const pricingSchemaJson = serializeJsonLd({
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebPage",
        name: m.pricing_meta_title(),
        url: pricingUrl,
        description: m.pricing_meta_description(),
        inLanguage: toBcp47LangTag(locale),
      },
      buildBreadcrumbSchema([
        { name: m.seo_home_breadcrumb(), item: buildHomeBreadcrumbItem(locale) },
        { name: m.nav_pricing(), item: pricingUrl },
      ]),
      buildFaqSchema(PRICING_FAQS),
    ],
  })

  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: pricingSchemaJson }}
      />
      <PricingClient />
    </>
  )
}
