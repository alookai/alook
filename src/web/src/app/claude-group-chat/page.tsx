import {
  buildCampaignPageMetadata,
  CampaignPillarRoute,
} from "@/components/home/campaign-pillar-route"

export const metadata = buildCampaignPageMetadata("claude-group-chat")

export default function Page() {
  return <CampaignPillarRoute variant="claude-group-chat" />
}
