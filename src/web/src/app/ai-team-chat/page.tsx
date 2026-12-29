import {
  buildCampaignPageMetadata,
  CampaignPillarRoute,
} from "@/components/home/campaign-pillar-route"

export const metadata = buildCampaignPageMetadata("ai-team-chat")

export default function Page() {
  return <CampaignPillarRoute variant="ai-team-chat" />
}
