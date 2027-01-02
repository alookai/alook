import type { Metadata } from "next"
import { notFound } from "next/navigation"
import {
  buildSecurityMetadata,
  SecurityView,
} from "@/app/security/security-view"
import {
  fromLocaleUrlSegment,
  generateLocalizedStaticParams,
} from "@/lib/i18n/public-routes"

export const dynamicParams = false
export const generateStaticParams = generateLocalizedStaticParams

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>
}): Promise<Metadata> {
  const { locale: segment } = await params
  const locale = fromLocaleUrlSegment(segment)
  if (!locale) return {}
  return buildSecurityMetadata(locale)
}

export default async function LocalizedSecurityPage({
  params,
}: {
  params: Promise<{ locale: string }>
}) {
  const { locale: segment } = await params
  const locale = fromLocaleUrlSegment(segment)
  if (!locale) notFound()
  return <SecurityView locale={locale} />
}
