import { buildSolutionsMd, createMarkdownResponse } from "@/lib/seo/markdown-mirrors";

export const dynamic = "force-static";

export function GET() {
  return createMarkdownResponse(buildSolutionsMd(), "https://alook.ai/solutions");
}
