import {
  MULTIPLAYER_AI_META_DESCRIPTION,
  MULTIPLAYER_AI_META_TITLE,
} from "@/components/home/multiplayer-ai-content"
import { MultiplayerAiPage } from "@/components/home/multiplayer-ai-page"
import { buildPublicPageMetadata } from "@/lib/seo/public-page-metadata"

export const metadata = buildPublicPageMetadata({
  title: MULTIPLAYER_AI_META_TITLE,
  description: MULTIPLAYER_AI_META_DESCRIPTION,
  path: "/multiplayer-ai",
})

export default function Page() {
  return <MultiplayerAiPage />
}
