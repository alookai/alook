import { buildDiscordAlternativeMd, createMarkdownResponse } from "@/lib/seo/markdown-mirrors";

export const dynamic = "force-static";

export function GET() {
  return createMarkdownResponse(buildDiscordAlternativeMd(), "https://alook.ai/discord-alternative");
}
