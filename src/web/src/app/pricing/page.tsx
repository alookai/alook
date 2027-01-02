import { buildPricingMetadata, PricingRouteView } from "./pricing-route-view"

export const metadata = buildPricingMetadata("en")

export default function PricingPage() {
  return <PricingRouteView locale="en" />
}
