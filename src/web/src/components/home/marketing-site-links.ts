import * as m from "#paraglide/messages"

export const MARKETING_SITE_LINKS = [
  { href: "/usecases", label: m.nav_use_cases(), usesDocumentNavigation: true },
  { href: "/download", label: m.nav_download(), usesDocumentNavigation: false },
  { href: "/pricing", label: m.nav_pricing(), usesDocumentNavigation: false },
  { href: "/blog", label: m.nav_blog(), usesDocumentNavigation: true },
  { href: "/contact", label: m.nav_contact(), usesDocumentNavigation: false },
] as const

type MarketingSiteLink = {
  readonly href: string
  readonly label: string
  readonly usesDocumentNavigation: boolean
  readonly mainOnly?: boolean
  readonly isDirectoryLink?: boolean
}

export const MARKETING_FOOTER_COLUMNS = [
  {
    title: m.nav_footer_col_product(),
    links: [
      { href: "/download", label: m.nav_download(), usesDocumentNavigation: false },
      { href: "/pricing", label: m.nav_pricing(), usesDocumentNavigation: false },
      { href: "/agents", label: m.nav_agents(), usesDocumentNavigation: false },
      { href: "/security", label: m.nav_security(), usesDocumentNavigation: false },
      { href: "/changelog", label: m.nav_changelog(), usesDocumentNavigation: false },
    ],
  },
  {
    title: m.nav_footer_col_solutions(),
    links: [
      { href: "/multiplayer-ai", label: m.nav_multiplayer_ai(), usesDocumentNavigation: false },
      { href: "/chatgpt-group-chat", label: m.nav_chatgpt_group_chat(), usesDocumentNavigation: false },
      { href: "/ai-team-chat", label: m.nav_ai_team_chat(), usesDocumentNavigation: false },
      { href: "/slack-alternative", label: m.nav_slack_alternative(), usesDocumentNavigation: false },
      { href: "/claude-group-chat", label: m.nav_claude_group_chat(), usesDocumentNavigation: false },
      {
        href: "/solutions",
        label: m.nav_all_solutions(),
        usesDocumentNavigation: false,
        mainOnly: true,
        isDirectoryLink: true,
      },
    ],
  },
  {
    title: m.nav_footer_col_resources(),
    links: [
      { href: "/usecases", label: m.nav_use_cases(), usesDocumentNavigation: true },
      { href: "/tutorials", label: m.nav_tutorials(), usesDocumentNavigation: true },
      { href: "/blog", label: m.nav_blog(), usesDocumentNavigation: true },
      { href: "/compare", label: m.nav_compare(), usesDocumentNavigation: false },
      { href: "/tools", label: m.nav_free_tools(), usesDocumentNavigation: false },
    ],
  },
  {
    title: m.nav_footer_col_company(),
    links: [
      { href: "/contact", label: m.nav_contact(), usesDocumentNavigation: false },
      { href: "/privacy", label: m.legal_privacy_title(), usesDocumentNavigation: false },
      { href: "/terms", label: m.legal_terms_title(), usesDocumentNavigation: false },
      { href: "/dpa", label: m.legal_dpa_footer_label(), usesDocumentNavigation: false },
      { href: "https://status.alook.ai", label: m.nav_status(), usesDocumentNavigation: true },
    ],
  },
] as const

export function getMarketingFooterColumns(zone: "main" | "blog" = "main") {
  return MARKETING_FOOTER_COLUMNS.map((column) => ({
    title: column.title,
    links: column.links.filter((link) => zone === "main" || !("mainOnly" in link && link.mainOnly)),
  }))
}

export const MARKETING_FOOTER_LINKS: readonly MarketingSiteLink[] = getMarketingFooterColumns("main").flatMap(
  (column): readonly MarketingSiteLink[] => column.links,
)

export const MARKETING_SITE_LINK_CLASS_NAME = "whitespace-nowrap px-3 py-2 text-sm transition-opacity duration-150 hover:opacity-70 aria-[current=page]:underline aria-[current=page]:underline-offset-6"

export const MARKETING_SITE_LINK_STYLE = {
  color: "var(--landing-text)",
  // Sans, like the footer and the page copy (QA #15).
  fontFamily: "var(--font-sans)",
} as const
