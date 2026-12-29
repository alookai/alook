import * as m from "#paraglide/messages"
import type { LandingScene } from "./landing-shell-motion-timeline"
import { BRAND_SLOGAN, BRAND_TITLE } from "@/lib/brand-copy"

export const LANDING_META_TITLE = BRAND_TITLE

export const LANDING_META_DESCRIPTION = m.home_meta_description()

export const LANDING_SECTION_ORDER = ["hero", "workspace", "use-cases", "testimonials", "value", "features", "faq", "closing"] as const

export const LANDING_HERO = {
  headline: BRAND_SLOGAN,
  headlineAccent: m.home_hero_headline_accent(),
  headlineLead: m.home_hero_headline_lead(),
  headlineConnector: m.common_and(),
  subline: m.home_hero_subline(),
  loggedOutCta: m.common_action_get_started(),
  loggedInCta: m.common_open_alook(),
  downloadCta: m.home_hero_download_cta(),
  desktopBenefitNote: m.home_hero_desktop_benefit(),
  webCtaLoggedOut: m.home_hero_web_cta_logged_out(),
  webCtaLoggedIn: m.home_hero_web_cta_logged_in(),
  openSourceLink: m.home_hero_open_source(),
  trustPoints: [
    m.home_hero_trust_free(),
    m.home_hero_trust_keep_ai(),
    m.home_hero_trust_invite(),
  ],
} as const

export type LandingValue = {
  id: string
  title: string
  accent: string
  description: string
  bullets: readonly string[]
  bulletLinks?: ReadonlyArray<{ label: string; href: string }>
  cta: string
  image: { src: string; alt: string }
}

export const LANDING_VALUES: readonly LandingValue[] = [
  {
    id: "context",
    title: m.home_value_context_title(),
    accent: m.home_value_context_accent(),
    description: m.home_value_context_desc(),
    bullets: [
      m.home_value_context_bullet_1(),
      m.home_value_context_bullet_2(),
      m.home_value_context_bullet_3(),
    ],
    bulletLinks: [
      { label: m.home_value_context_bullet_1_link(), href: "/agents" },
    ],
    cta: m.home_value_context_cta(),
    image: { src: "/landing/values/context.webp", alt: m.home_value_context_img_alt() },
  },
  {
    id: "flows",
    title: m.home_value_flows_title(),
    accent: m.home_value_flows_accent(),
    description: m.home_value_flows_desc(),
    bullets: [
      m.home_value_flows_bullet_1(),
      m.home_value_flows_bullet_2(),
      m.home_value_flows_bullet_3(),
    ],
    cta: m.home_value_flows_cta(),
    image: { src: "/landing/values/flows.webp", alt: m.home_value_flows_img_alt() },
  },
  {
    id: "attention",
    title: m.home_value_attention_title(),
    accent: m.home_value_attention_accent(),
    description: m.home_value_attention_desc(),
    bullets: [
      m.home_value_attention_bullet_1(),
      m.home_value_attention_bullet_2(),
      m.home_value_attention_bullet_3(),
    ],
    bulletLinks: [
      { label: m.home_value_attention_bullet_2_link(), href: "/security" },
    ],
    cta: m.home_action_connect_agent(),
    image: { src: "/landing/values/attention.webp", alt: m.home_value_attention_img_alt() },
  },
]

export const LANDING_GALLERY: ReadonlyArray<{
  scene: LandingScene
  label: string
}> = [
  {
    scene: "server",
    label: m.home_gallery_server(),
  },
  {
    scene: "spaces",
    label: m.home_gallery_spaces(),
  },
  {
    scene: "provider",
    label: m.home_gallery_provider(),
  },
  {
    scene: "machine",
    label: m.home_gallery_machine(),
  },
  {
    scene: "automation",
    label: m.home_gallery_automation(),
  },
  {
    scene: "schedules",
    label: m.home_gallery_schedules(),
  },
  {
    scene: "chat-apps",
    label: m.home_gallery_chat_apps(),
  },
] as const

export const LANDING_MACHINE_INTRO = m.home_machine_intro()

export const LANDING_AGENT = {
  name: "Alli",
  handle: "Alli#8145",
  seed: "landing-alli",
} as const

export const LANDING_CONTINUITY = {
  kicker: m.home_continuity_kicker(),
  headline: m.home_continuity_headline(),
  description: m.home_continuity_desc(),
} as const

export const LANDING_PROVIDERS = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "grok", label: "Grok Build" },
  { id: "cursor", label: "Cursor" },
  { id: "opencode", label: "OpenCode" },
  { id: "pi", label: "Pi" },
  { id: "antigravity", label: "Antigravity" },
  { id: "qoder", label: "Qoder" },
  { id: "copilot", label: "GitHub Copilot" },
] as const

export const HOME_FAQS: ReadonlyArray<{
  question: string
  answer: string
  link?: { label: string; href: string }
}> = [
  {
    question: m.home_faq_what_q(),
    answer: m.home_faq_what_a(),
  },
  {
    question: m.home_faq_why_q(),
    answer: m.home_faq_why_a(),
  },
  {
    question: m.home_faq_vs_agents_q(),
    answer: m.home_faq_vs_agents_a(),
  },
  {
    question: m.home_faq_vs_discord_q(),
    answer: m.home_faq_vs_discord_a(),
  },
  {
    question: m.home_faq_vs_cloud_q(),
    answer: m.home_faq_vs_cloud_a(),
  },
  {
    question: m.home_faq_get_started_q(),
    answer: m.home_faq_get_started_a(),
    link: {
      label: m.home_faq_get_started_link(),
      href: "https://github.com/alookai/alook",
    },
  },
  {
    question: m.home_faq_away_q(),
    answer: m.home_faq_away_a(),
  },
  {
    question: m.home_faq_privacy_q(),
    answer: m.home_faq_privacy_a(),
    link: {
      label: m.common_security_self_hosting(),
      href: "/security",
    },
  },
]

export const FAQ_PAGE_SCHEMA = {
  "@context": "https://schema.org",
  "@type": "FAQPage",
  mainEntity: HOME_FAQS.map(({ question, answer }) => ({
    "@type": "Question",
    name: question,
    acceptedAnswer: {
      "@type": "Answer",
      text: answer,
    },
  })),
} as const
