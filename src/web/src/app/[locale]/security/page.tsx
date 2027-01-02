import type { Metadata } from "next"
import {
  buildSecurityMetadata,
  SecurityView,
} from "@/app/security/security-view"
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
  return buildSecurityMetadata(fromLocaleUrlSegment(segment) ?? "en")
}

export default async function LocalizedSecurityPage({
  params,
}: {
  params: Promise<{ locale: string }>
}) {
  const { locale: segment } = await params
  return <SecurityView locale={fromLocaleUrlSegment(segment) ?? "en"} />
}
