import type { Metadata } from "next"
import { notFound } from "next/navigation"
import * as m from "#paraglide/messages"
import { SolutionsHubView } from "@/components/solutions/solutions-hub-view"
import {
  fromLocaleUrlSegment,
  generateLocalizedStaticParams,
} from "@/lib/i18n/public-routes"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"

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
  return buildPublicPageMetadata({
    title: m.seo_solutions_meta_title(),
    description: m.seo_solutions_meta_desc(),
    path: "/solutions",
    locale,
    alternateTypes: { "text/markdown": "/solutions.md" },
  })
}

export default async function LocalizedSolutionsPage({
  params,
}: {
  params: Promise<{ locale: string }>
}) {
  const { locale: segment } = await params
  const locale = fromLocaleUrlSegment(segment)
  if (!locale) notFound()
  return <SolutionsHubView locale={locale} />
}
