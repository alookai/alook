import * as m from "#paraglide/messages"
import { CompareHubView } from "@/components/compare/compare-hub-view"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"

export const metadata = buildPublicPageMetadata({
  title: m.seo_compare_hub_meta_title(),
  description: m.seo_compare_hub_meta_desc(),
  path: "/compare",
})

export default function ComparePage() {
  return <CompareHubView />
}
