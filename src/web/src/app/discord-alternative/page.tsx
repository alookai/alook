import * as m from "#paraglide/messages"
import {
  DISCORD_ALTERNATIVE_META_DESCRIPTION,
  DISCORD_ALTERNATIVE_META_TITLE,
} from "@/components/home/discord-alternative-content"
import { DiscordAlternativePage } from "@/components/home/discord-alternative-page"
import { LANDING_RELEASE_PREVIEW } from "@/lib/changelog-summary"
import { buildRootPillarSchema } from "@/lib/seo/json-ld"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"

export const metadata = buildPublicPageMetadata({
  title: DISCORD_ALTERNATIVE_META_TITLE,
  description: DISCORD_ALTERNATIVE_META_DESCRIPTION,
  path: "/discord-alternative",
  alternateTypes: { "text/markdown": "/discord-alternative.md" },
})

const pageSchemaJson = buildRootPillarSchema({
  title: DISCORD_ALTERNATIVE_META_TITLE,
  description: DISCORD_ALTERNATIVE_META_DESCRIPTION,
  path: "/discord-alternative",
  breadcrumbLabel: m.nav_discord_alternative(),
  dateModified: "2026-12-21",
})

export default function Page() {
  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: pageSchemaJson }} />
      <DiscordAlternativePage releasePreview={LANDING_RELEASE_PREVIEW} />
    </>
  )
}
