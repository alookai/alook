import * as m from "#paraglide/messages"

type SolutionSlug =
  | "multiplayer-ai"
  | "ai-team-chat"
  | "chatgpt-group-chat"
  | "claude-group-chat"
  | "discord-alternative"
  | "slack-alternative"

type SolutionCardItem = {
  readonly slug: SolutionSlug
  readonly href: `/${SolutionSlug}`
  readonly title: string
  readonly tag: string
  readonly summary: string
  readonly icon: "users" | "messages" | "sparkles" | "bot" | "hash" | "repeat"
}

export function getAllSolutionCards(): readonly SolutionCardItem[] {
  return [
    {
      slug: "multiplayer-ai",
      href: "/multiplayer-ai",
      title: m.nav_multiplayer_ai(),
      tag: m.seo_solutions_tag_multiplayer(),
      summary: m.seo_solutions_card_multiplayer_desc(),
      icon: "users",
    },
    {
      slug: "ai-team-chat",
      href: "/ai-team-chat",
      title: m.nav_ai_team_chat(),
      tag: m.seo_solutions_tag_team_chat(),
      summary: m.seo_solutions_card_team_chat_desc(),
      icon: "messages",
    },
    {
      slug: "chatgpt-group-chat",
      href: "/chatgpt-group-chat",
      title: m.nav_chatgpt_group_chat(),
      tag: m.seo_solutions_tag_chatgpt(),
      summary: m.seo_solutions_card_chatgpt_desc(),
      icon: "sparkles",
    },
    {
      slug: "claude-group-chat",
      href: "/claude-group-chat",
      title: m.nav_claude_group_chat(),
      tag: m.seo_solutions_tag_claude(),
      summary: m.seo_solutions_card_claude_desc(),
      icon: "bot",
    },
    {
      slug: "discord-alternative",
      href: "/discord-alternative",
      title: m.nav_discord_alternative(),
      tag: m.seo_solutions_tag_discord(),
      summary: m.seo_solutions_card_discord_desc(),
      icon: "hash",
    },
    {
      slug: "slack-alternative",
      href: "/slack-alternative",
      title: m.nav_slack_alternative(),
      tag: m.seo_solutions_tag_slack(),
      summary: m.seo_solutions_card_slack_desc(),
      icon: "repeat",
    },
  ]
}
