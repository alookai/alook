import type { Metadata } from "next"
import {
  buildPricingMetadata,
  PricingRouteView,
} from "@/app/pricing/pricing-route-view"
import {
  fromLocaleUrlSegment,
  generateLocalizedStaticParams,
} from "@/lib/i18n/public-routes"

export const generateStaticParams = generateLocalizedStaticParams

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>
}): Promise<Metadata> {
  const { locale: segment } = await params
  return buildPricingMetadata(fromLocaleUrlSegment(segment) ?? "en")
}

export default async function LocalizedPricingPage({
  params,
}: {
  params: Promise<{ locale: string }>
}) {
  const { locale: segment } = await params
  return <PricingRouteView locale={fromLocaleUrlSegment(segment) ?? "en"} />
}
