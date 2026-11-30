import { getCloudflareContext } from "@opennextjs/cloudflare"
import { AlookPagePublicTokenSchema, queries } from "@alook/shared"
import type { Metadata } from "next"
import { PublicPageUnavailable, PublicPageViewer } from "@/components/community/pages/public-page-viewer"
import { getPrimaryDb } from "@/lib/db"

export const dynamic = "force-dynamic"

async function lookupPublicPage(rawToken: string) {
  const parsed = AlookPagePublicTokenSchema.safeParse(rawToken)
  if (!parsed.success) return null
  const { env } = await getCloudflareContext({ async: true })
  return queries.communityPage.getPageByPublicShareToken(getPrimaryDb(env.DB), parsed.data)
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ token: string }>
}): Promise<Metadata> {
  const { token } = await params
  const page = await lookupPublicPage(token)
  return {
    title: page ? `${page.title} · Alook` : "Page unavailable · Alook",
    referrer: "no-referrer",
    robots: { index: false, follow: false },
  }
}

export default async function PublicSharedPage({
  params,
}: {
  params: Promise<{ token: string }>
}) {
  const { token } = await params
  const page = await lookupPublicPage(token)
  if (!page) return <PublicPageUnavailable />
  return <PublicPageViewer token={token} title={page.title} />
}
