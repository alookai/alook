import * as m from "#paraglide/messages"
import { SolutionsHubView } from "@/components/solutions/solutions-hub-view"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"

export const metadata = buildPublicPageMetadata({
  title: m.seo_solutions_meta_title(),
  description: m.seo_solutions_meta_desc(),
  path: "/solutions",
  alternateTypes: { "text/markdown": "/solutions.md" },
})

export default function SolutionsPage() {
  return <SolutionsHubView />
}
