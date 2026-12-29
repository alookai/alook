import type { Metadata } from "next"
import { notFound } from "next/navigation"
import * as m from "#paraglide/messages"
import { CompareDetailView } from "@/components/compare/compare-detail-view"
import { COMPARE_PAGES, getComparisonPage } from "@/lib/compare"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"

export function generateStaticParams() {
  return COMPARE_PAGES.map(({ slug }) => ({ slug }))
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>
}): Promise<Metadata> {
  const { slug } = await params
  const page = getComparisonPage(slug)
  if (!page) return {}
  return buildPublicPageMetadata({
    title: m.seo_compare_detail_meta_title({ name: page.competitorName }),
    description: page.metaDescription ?? page.heroDescription,
    path: `/compare/${page.slug}`,
    alternateTypes: { "text/markdown": `/compare/${page.slug}.md` },
  })
}

export default async function CompareDetailPage({
  params,
}: {
  params: Promise<{ slug: string }>
}) {
  const { slug } = await params
  const page = getComparisonPage(slug)
  if (!page) notFound()
  return <CompareDetailView page={page} />
}
