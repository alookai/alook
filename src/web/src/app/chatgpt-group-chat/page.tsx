import { CAMPAIGN_LANDING_PAGES } from "@/components/home/campaign-landing-content"
import { CampaignLandingPage } from "@/components/home/campaign-landing-page"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"

const page = CAMPAIGN_LANDING_PAGES["chatgpt-group-chat"]

export const metadata = buildPublicPageMetadata({
  title: page.meta.title,
  description: page.meta.description,
  path: page.path,
})

export default function Page() {
  return <CampaignLandingPage variant="chatgpt-group-chat" />
}
