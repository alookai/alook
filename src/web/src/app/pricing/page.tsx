import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import PricingClient from "./pricing-client"

export const metadata = buildPublicPageMetadata({
  title: "Pricing — Free, Studio & House Plans — Alook",
  description:
    "Compare Alook Free, Studio, and House plans for your bots and machines. No model markup — bring your existing Claude Code, Codex, or Cursor subscriptions.",
  path: "/pricing",
});

export default function PricingPage() {
  return <PricingClient />
}
