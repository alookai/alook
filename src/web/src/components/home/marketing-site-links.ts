export const MARKETING_SITE_LINKS = [
  { href: "/usecases", label: "Use Cases", usesDocumentNavigation: true },
  { href: "/download", label: "Download", usesDocumentNavigation: false },
  { href: "/pricing", label: "Pricing", usesDocumentNavigation: false },
  { href: "/blog", label: "Blog", usesDocumentNavigation: true },
  { href: "/contact", label: "Contact", usesDocumentNavigation: false },
] as const

type MarketingSiteLink = {
  readonly href: string
  readonly label: string
  readonly usesDocumentNavigation: boolean
  readonly mainOnly?: boolean
}

export const MARKETING_FOOTER_COLUMNS = [
  {
    title: "Product",
    links: [
      { href: "/download", label: "Download", usesDocumentNavigation: false },
      { href: "/pricing", label: "Pricing", usesDocumentNavigation: false },
      { href: "/agents", label: "Agents", usesDocumentNavigation: false },
      { href: "/security", label: "Security", usesDocumentNavigation: false },
      { href: "/changelog", label: "Changelog", usesDocumentNavigation: false, mainOnly: true },
    ],
  },
  {
    title: "Solutions",
    links: [
      { href: "/multiplayer-ai", label: "Multiplayer AI", usesDocumentNavigation: false },
      { href: "/chatgpt-group-chat", label: "ChatGPT Group Chat", usesDocumentNavigation: false },
      { href: "/claude-group-chat", label: "Claude Group Chat", usesDocumentNavigation: false },
      { href: "/discord-alternative", label: "Discord Alternative", usesDocumentNavigation: false },
    ],
  },
  {
    title: "Resources",
    links: [
      { href: "/usecases", label: "Use Cases", usesDocumentNavigation: true },
      { href: "/tutorials", label: "Tutorials", usesDocumentNavigation: true },
      { href: "/blog", label: "Blog", usesDocumentNavigation: true },
      { href: "/compare", label: "Compare", usesDocumentNavigation: false },
      { href: "/tools/agents-md-generator", label: "AGENTS.md Generator", usesDocumentNavigation: false, mainOnly: true },
    ],
  },
  {
    title: "Company",
    links: [
      { href: "/contact", label: "Contact", usesDocumentNavigation: false },
      { href: "/privacy", label: "Privacy Policy", usesDocumentNavigation: false },
      { href: "/terms", label: "Terms of Service", usesDocumentNavigation: false },
    ],
  },
] as const

export const MARKETING_FOOTER_LINKS: readonly MarketingSiteLink[] = MARKETING_FOOTER_COLUMNS.flatMap(
  (column): readonly MarketingSiteLink[] => column.links,
)

export function getMarketingFooterColumns(zone: "main" | "blog" = "main") {
  return MARKETING_FOOTER_COLUMNS.map((column) => ({
    title: column.title,
    links: column.links.filter((link) => zone === "main" || !("mainOnly" in link && link.mainOnly)),
  }))
}

export const MARKETING_SITE_LINK_CLASS_NAME = "whitespace-nowrap px-3 py-2 text-sm transition-opacity duration-150 hover:opacity-70 aria-[current=page]:underline aria-[current=page]:underline-offset-6"

export const MARKETING_SITE_LINK_STYLE = {
  color: "var(--landing-text)",
  // Sans, like the footer and the page copy (QA #15).
  fontFamily: "var(--font-sans)",
} as const
