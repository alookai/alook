import {
  buildCampaignPageMetadata,
  CampaignPillarRoute,
} from "@/components/home/campaign-pillar-route"

export const metadata = buildCampaignPageMetadata("slack-alternative")

export default function Page() {
  return <CampaignPillarRoute variant="slack-alternative" />
}
