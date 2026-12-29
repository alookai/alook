import * as m from "#paraglide/messages"
import {
  buildBreadcrumbSchema,
  buildFaqSchema,
  serializeJsonLd,
} from "@/lib/seo/json-ld"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import PricingClient from "./pricing-client"
import { PRICING_FAQS } from "./pricing-faqs"

export const metadata = buildPublicPageMetadata({
  title: m.pricing_meta_title(),
  description: m.pricing_meta_description(),
  path: "/pricing",
  alternateTypes: { "text/markdown": "/pricing.md" },
});

const pricingSchemaJson = serializeJsonLd({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebPage",
      name: m.pricing_meta_title(),
      url: "https://alook.ai/pricing",
      description: m.pricing_meta_description(),
    },
    buildBreadcrumbSchema([
      { name: m.seo_home_breadcrumb(), item: "https://alook.ai/" },
      { name: m.pricing_eyebrow(), item: "https://alook.ai/pricing" },
    ]),
    buildFaqSchema(PRICING_FAQS),
  ],
});

export default function PricingPage() {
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
