import {
  buildCampaignPageMetadata,
  CampaignPillarRoute,
} from "@/components/home/campaign-pillar-route"

export const metadata = buildCampaignPageMetadata("multiplayer-ai")

export default function Page() {
  return <CampaignPillarRoute variant="multiplayer-ai" />
}
