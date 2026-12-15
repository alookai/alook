import { createAgentRuntimeMarkdownResponse } from "@/lib/seo/markdown-mirrors";

export const dynamic = "force-static";

export function GET() {
  return createAgentRuntimeMarkdownResponse("antigravity");
}
