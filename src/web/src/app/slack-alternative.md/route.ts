import { createCampaignMarkdownResponse } from "@/lib/seo/markdown-mirrors";

export const dynamic = "force-static";

export function GET() {
  return createCampaignMarkdownResponse("slack-alternative");
}
