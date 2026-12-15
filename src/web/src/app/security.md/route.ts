import { buildSecurityMd, createMarkdownResponse } from "@/lib/seo/markdown-mirrors";

export const dynamic = "force-static";

export function GET() {
  return createMarkdownResponse(buildSecurityMd(), "https://alook.ai/security");
}
