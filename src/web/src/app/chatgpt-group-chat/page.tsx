import {
  buildCampaignPageMetadata,
  CampaignPillarRoute,
} from "@/components/home/campaign-pillar-route"

export const metadata = buildCampaignPageMetadata("chatgpt-group-chat")

export default function Page() {
  return <CampaignPillarRoute variant="chatgpt-group-chat" />
}
