import { createCompareMarkdownResponse } from "@/lib/seo/markdown-mirrors";

export const dynamic = "force-static";

export function GET() {
  return createCompareMarkdownResponse("alook-vs-claude-cowork");
}
