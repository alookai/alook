import { buildIndexMd, createMarkdownResponse } from "@/lib/seo/markdown-mirrors";

export const dynamic = "force-static";

export function GET() {
  return createMarkdownResponse(buildIndexMd(), "https://alook.ai/");
}
