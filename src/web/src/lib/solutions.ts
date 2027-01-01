import * as m from "#paraglide/messages"
import type { SolutionSlug } from "@/lib/product-analytics-contract"

type SolutionIcon = "users" | "messages" | "sparkles" | "bot" | "hash" | "repeat"

type SolutionCardItem = {
  readonly slug: SolutionSlug
  readonly href: `/${SolutionSlug}`
  readonly title: string
  readonly tag: string
  readonly summary: string
  readonly icon: SolutionIcon
}

export function getAllSolutionCards(): readonly SolutionCardItem[] {
  const rows: readonly [SolutionSlug, string, string, string, SolutionIcon][] = [
    ["multiplayer-ai", m.nav_multiplayer_ai(), m.seo_solutions_tag_multiplayer(),
      m.seo_solutions_card_multiplayer_desc(), "users"],
    ["ai-team-chat", m.nav_ai_team_chat(), m.seo_solutions_tag_team_chat(),
      m.seo_solutions_card_team_chat_desc(), "messages"],
    ["chatgpt-group-chat", m.nav_chatgpt_group_chat(), m.seo_solutions_tag_chatgpt(),
      m.seo_solutions_card_chatgpt_desc(), "sparkles"],
    ["claude-group-chat", m.nav_claude_group_chat(), m.seo_solutions_tag_claude(),
      m.seo_solutions_card_claude_desc(), "bot"],
    ["discord-alternative", m.nav_discord_alternative(), m.seo_solutions_tag_discord(),
      m.seo_solutions_card_discord_desc(), "hash"],
    ["slack-alternative", m.nav_slack_alternative(), m.seo_solutions_tag_slack(),
      m.seo_solutions_card_slack_desc(), "repeat"],
  ]
  return rows.map(([slug, title, tag, summary, icon]) => ({
    slug,
    href: `/${slug}`,
    title,
    tag,
    summary,
    icon,
  }))
}
