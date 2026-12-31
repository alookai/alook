import { common_action_get_started } from "#paraglide/messages/common_action_get_started"
import { common_open_alook } from "#paraglide/messages/common_open_alook"
import { common_security_self_hosting } from "#paraglide/messages/common_security_self_hosting"
import { home_action_connect_agent } from "#paraglide/messages/home_action_connect_agent"
import { home_continuity_desc } from "#paraglide/messages/home_continuity_desc"
import { home_continuity_headline } from "#paraglide/messages/home_continuity_headline"
import { home_continuity_kicker } from "#paraglide/messages/home_continuity_kicker"
import { home_faq_away_a } from "#paraglide/messages/home_faq_away_a"
import { home_faq_away_q } from "#paraglide/messages/home_faq_away_q"
import { home_faq_get_started_a } from "#paraglide/messages/home_faq_get_started_a"
import { home_faq_get_started_link } from "#paraglide/messages/home_faq_get_started_link"
import { home_faq_get_started_q } from "#paraglide/messages/home_faq_get_started_q"
import { home_faq_privacy_a } from "#paraglide/messages/home_faq_privacy_a"
import { home_faq_privacy_q } from "#paraglide/messages/home_faq_privacy_q"
import { home_faq_vs_agents_a } from "#paraglide/messages/home_faq_vs_agents_a"
import { home_faq_vs_agents_q } from "#paraglide/messages/home_faq_vs_agents_q"
import { home_faq_vs_cloud_a } from "#paraglide/messages/home_faq_vs_cloud_a"
import { home_faq_vs_cloud_q } from "#paraglide/messages/home_faq_vs_cloud_q"
import { home_faq_vs_discord_a } from "#paraglide/messages/home_faq_vs_discord_a"
import { home_faq_vs_discord_q } from "#paraglide/messages/home_faq_vs_discord_q"
import { home_faq_what_a } from "#paraglide/messages/home_faq_what_a"
import { home_faq_what_q } from "#paraglide/messages/home_faq_what_q"
import { home_faq_why_a } from "#paraglide/messages/home_faq_why_a"
import { home_faq_why_q } from "#paraglide/messages/home_faq_why_q"
import { home_feature_automation_desc } from "#paraglide/messages/home_feature_automation_desc"
import { home_feature_schedules_desc } from "#paraglide/messages/home_feature_schedules_desc"
import { home_gallery_chat_apps } from "#paraglide/messages/home_gallery_chat_apps"
import { home_gallery_machine } from "#paraglide/messages/home_gallery_machine"
import { home_gallery_provider } from "#paraglide/messages/home_gallery_provider"
import { home_gallery_server } from "#paraglide/messages/home_gallery_server"
import { home_gallery_spaces } from "#paraglide/messages/home_gallery_spaces"
import { home_hero_desktop_benefit } from "#paraglide/messages/home_hero_desktop_benefit"
import { home_hero_download_cta } from "#paraglide/messages/home_hero_download_cta"
import { home_hero_headline_accent } from "#paraglide/messages/home_hero_headline_accent"
import { home_hero_headline_template } from "#paraglide/messages/home_hero_headline_template"
import { home_hero_open_source } from "#paraglide/messages/home_hero_open_source"
import { home_hero_subline } from "#paraglide/messages/home_hero_subline"
import { home_hero_trust_free } from "#paraglide/messages/home_hero_trust_free"
import { home_hero_trust_invite } from "#paraglide/messages/home_hero_trust_invite"
import { home_hero_trust_keep_ai } from "#paraglide/messages/home_hero_trust_keep_ai"
import { home_hero_web_cta_logged_in } from "#paraglide/messages/home_hero_web_cta_logged_in"
import { home_hero_web_cta_logged_out } from "#paraglide/messages/home_hero_web_cta_logged_out"
import { home_machine_intro } from "#paraglide/messages/home_machine_intro"
import { home_meta_description } from "#paraglide/messages/home_meta_description"
import { home_value_attention_accent } from "#paraglide/messages/home_value_attention_accent"
import { home_value_attention_bullet_1 } from "#paraglide/messages/home_value_attention_bullet_1"
import { home_value_attention_bullet_2 } from "#paraglide/messages/home_value_attention_bullet_2"
import { home_value_attention_bullet_2_link } from "#paraglide/messages/home_value_attention_bullet_2_link"
import { home_value_attention_bullet_3 } from "#paraglide/messages/home_value_attention_bullet_3"
import { home_value_attention_desc } from "#paraglide/messages/home_value_attention_desc"
import { home_value_attention_img_alt } from "#paraglide/messages/home_value_attention_img_alt"
import { home_value_attention_title } from "#paraglide/messages/home_value_attention_title"
import { home_value_context_accent } from "#paraglide/messages/home_value_context_accent"
import { home_value_context_bullet_1 } from "#paraglide/messages/home_value_context_bullet_1"
import { home_value_context_bullet_1_link } from "#paraglide/messages/home_value_context_bullet_1_link"
import { home_value_context_bullet_2 } from "#paraglide/messages/home_value_context_bullet_2"
import { home_value_context_bullet_3 } from "#paraglide/messages/home_value_context_bullet_3"
import { home_value_context_cta } from "#paraglide/messages/home_value_context_cta"
import { home_value_context_desc } from "#paraglide/messages/home_value_context_desc"
import { home_value_context_img_alt } from "#paraglide/messages/home_value_context_img_alt"
import { home_value_context_title } from "#paraglide/messages/home_value_context_title"
import { home_value_flows_accent } from "#paraglide/messages/home_value_flows_accent"
import { home_value_flows_bullet_1 } from "#paraglide/messages/home_value_flows_bullet_1"
import { home_value_flows_bullet_2 } from "#paraglide/messages/home_value_flows_bullet_2"
import { home_value_flows_bullet_3 } from "#paraglide/messages/home_value_flows_bullet_3"
import { home_value_flows_cta } from "#paraglide/messages/home_value_flows_cta"
import { home_value_flows_desc } from "#paraglide/messages/home_value_flows_desc"
import { home_value_flows_img_alt } from "#paraglide/messages/home_value_flows_img_alt"
import { home_value_flows_title } from "#paraglide/messages/home_value_flows_title"
import type { LandingScene } from "./landing-shell-motion-timeline"
import { BRAND_SLOGAN, BRAND_TITLE } from "@/lib/brand-copy"

export const LANDING_META_TITLE = BRAND_TITLE

export const LANDING_META_DESCRIPTION = home_meta_description()

export const LANDING_SECTION_ORDER = ["hero", "workspace", "use-cases", "testimonials", "value", "features", "faq", "closing"] as const

export function getLandingHeroHeadlineCopy() {
  return {
    accent: home_hero_headline_accent(),
    template: home_hero_headline_template({ accent: "\u0001", agent: "\u0002" }),
  }
}

export const LANDING_HERO = {
  headline: BRAND_SLOGAN,
  headlineAccent: home_hero_headline_accent(),
  headlineTemplate: home_hero_headline_template({ accent: "\u0001", agent: "\u0002" }),
  subline: home_hero_subline(),
  loggedOutCta: common_action_get_started(),
  loggedInCta: common_open_alook(),
  downloadCta: home_hero_download_cta(),
  desktopBenefitNote: home_hero_desktop_benefit(),
  webCtaLoggedOut: home_hero_web_cta_logged_out(),
  webCtaLoggedIn: home_hero_web_cta_logged_in(),
  openSourceLink: home_hero_open_source(),
  trustPoints: [
    home_hero_trust_free(),
    home_hero_trust_keep_ai(),
    home_hero_trust_invite(),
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
    title: home_value_context_title(),
    accent: home_value_context_accent(),
    description: home_value_context_desc(),
    bullets: [
      home_value_context_bullet_1(),
      home_value_context_bullet_2(),
      home_value_context_bullet_3(),
    ],
    bulletLinks: [
      { label: home_value_context_bullet_1_link(), href: "/agents" },
    ],
    cta: home_value_context_cta(),
    image: { src: "/landing/values/context.webp", alt: home_value_context_img_alt() },
  },
  {
    id: "flows",
    title: home_value_flows_title(),
    accent: home_value_flows_accent(),
    description: home_value_flows_desc(),
    bullets: [
      home_value_flows_bullet_1(),
      home_value_flows_bullet_2(),
      home_value_flows_bullet_3(),
    ],
    cta: home_value_flows_cta(),
    image: { src: "/landing/values/flows.webp", alt: home_value_flows_img_alt() },
  },
  {
    id: "attention",
    title: home_value_attention_title(),
    accent: home_value_attention_accent(),
    description: home_value_attention_desc(),
    bullets: [
      home_value_attention_bullet_1(),
      home_value_attention_bullet_2(),
      home_value_attention_bullet_3(),
    ],
    bulletLinks: [
      { label: home_value_attention_bullet_2_link(), href: "/security" },
    ],
    cta: home_action_connect_agent(),
    image: { src: "/landing/values/attention.webp", alt: home_value_attention_img_alt() },
  },
]

export const LANDING_GALLERY: ReadonlyArray<{
  scene: LandingScene
  label: string
}> = [
  {
    scene: "server",
    label: home_gallery_server(),
  },
  {
    scene: "spaces",
    label: home_gallery_spaces(),
  },
  {
    scene: "provider",
    label: home_gallery_provider(),
  },
  {
    scene: "machine",
    label: home_gallery_machine(),
  },
  {
    scene: "automation",
    label: home_feature_automation_desc(),
  },
  {
    scene: "schedules",
    label: home_feature_schedules_desc(),
  },
  {
    scene: "chat-apps",
    label: home_gallery_chat_apps(),
  },
] as const

export const LANDING_MACHINE_INTRO = home_machine_intro()

export const LANDING_AGENT = {
  name: "Alli",
  handle: "Alli#8145",
  seed: "landing-alli",
} as const

export const LANDING_CONTINUITY = {
  kicker: home_continuity_kicker(),
  headline: home_continuity_headline(),
  description: home_continuity_desc(),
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
    question: home_faq_what_q(),
    answer: home_faq_what_a(),
  },
  {
    question: home_faq_why_q(),
    answer: home_faq_why_a(),
  },
  {
    question: home_faq_vs_agents_q(),
    answer: home_faq_vs_agents_a(),
  },
  {
    question: home_faq_vs_discord_q(),
    answer: home_faq_vs_discord_a(),
  },
  {
    question: home_faq_vs_cloud_q(),
    answer: home_faq_vs_cloud_a(),
  },
  {
    question: home_faq_get_started_q(),
    answer: home_faq_get_started_a(),
    link: {
      label: home_faq_get_started_link(),
      href: "https://github.com/alookai/alook",
    },
  },
  {
    question: home_faq_away_q(),
    answer: home_faq_away_a(),
  },
  {
    question: home_faq_privacy_q(),
    answer: home_faq_privacy_a(),
    link: {
      label: common_security_self_hosting(),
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
