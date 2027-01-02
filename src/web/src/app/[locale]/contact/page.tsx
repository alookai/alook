import type { Metadata } from "next"
import { notFound } from "next/navigation"
import {
  buildContactMetadata,
  ContactView,
} from "@/app/contact/contact-view"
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
  return buildContactMetadata(locale)
}

export default async function LocalizedContactPage({
  params,
}: {
  params: Promise<{ locale: string }>
}) {
  const { locale: segment } = await params
  if (!fromLocaleUrlSegment(segment)) notFound()
  return <ContactView />
}
