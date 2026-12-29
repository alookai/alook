import * as m from "#paraglide/messages"
import { AgentsHubView } from "@/components/agents/agents-hub-view"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"

export const metadata = buildPublicPageMetadata({
  title: m.agents_hub_meta_title(),
  description: m.agents_hub_meta_description(),
  path: "/agents",
})

export default function AgentsPage() {
  return <AgentsHubView />
}
