import {
  buildBreadcrumbSchema,
  buildFaqSchema,
  serializeJsonLd,
} from "@/lib/seo/json-ld"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import PricingClient from "./pricing-client"
import { PRICING_FAQS } from "./pricing-faqs"

export const metadata = buildPublicPageMetadata({
  title: "Pricing — Free, Studio & House Plans — Alook",
  description:
    "Compare Alook Free, Studio, and House plans for your bots and machines. No model markup — bring your existing Claude Code, Codex, or Cursor subscriptions.",
  path: "/pricing",
  alternateTypes: { "text/markdown": "/pricing.md" },
});

const pricingSchemaJson = serializeJsonLd({
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "WebPage",
      name: "Pricing — Free, Studio & House Plans — Alook",
      url: "https://alook.ai/pricing",
      description:
        "Compare Alook Free, Studio, and House plans for your bots and machines. No model markup — bring your existing Claude Code, Codex, or Cursor subscriptions.",
    },
    buildBreadcrumbSchema([
      { name: "Home", item: "https://alook.ai/" },
      { name: "Pricing", item: "https://alook.ai/pricing" },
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
