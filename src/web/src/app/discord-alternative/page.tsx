import {
  DISCORD_ALTERNATIVE_META_DESCRIPTION,
  DISCORD_ALTERNATIVE_META_TITLE,
} from "@/components/home/discord-alternative-content"
import { DiscordAlternativePage } from "@/components/home/discord-alternative-page"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"

export const metadata = buildPublicPageMetadata({
  title: DISCORD_ALTERNATIVE_META_TITLE,
  description: DISCORD_ALTERNATIVE_META_DESCRIPTION,
  path: "/discord-alternative",
})

export default function Page() {
  return <DiscordAlternativePage />
}
