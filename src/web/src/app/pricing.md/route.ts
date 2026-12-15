import { buildPricingMd, createMarkdownResponse } from "@/lib/seo/markdown-mirrors";

export const dynamic = "force-static";

export function GET() {
  return createMarkdownResponse(buildPricingMd(), "https://alook.ai/pricing");
}
