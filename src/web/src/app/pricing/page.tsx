import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"
import PricingClient from "./pricing-client"

export const dynamic = "force-dynamic"

export const metadata = buildPublicPageMetadata({
  title: "Pricing — cojoin.app",
  description:
    "Compare cojoin.app Free, Studio, and House plans for active bots and online machines. Different intelligence. One team.",
  path: "/pricing",
})

export default function PricingPage() {
  return <PricingClient />
}
