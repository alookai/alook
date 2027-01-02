import type { Metadata } from "next"
import {
  buildContactMetadata,
  ContactView,
} from "@/app/contact/contact-view"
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
  return buildContactMetadata(fromLocaleUrlSegment(segment) ?? "en")
}

export default function LocalizedContactPage() {
  return <ContactView />
}
