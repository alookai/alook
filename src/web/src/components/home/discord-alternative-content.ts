import * as m from "#paraglide/messages"
import type { LandingValue } from "./landing-content"
import type { LandingFaqItem } from "./homepage-faq"

export const DISCORD_ALTERNATIVE_META_TITLE = m.campaign_discord_meta_title()

export const DISCORD_ALTERNATIVE_META_DESCRIPTION = m.campaign_discord_meta_description()

export const DISCORD_ALTERNATIVE_HERO = {
  headlineAccent: m.campaign_discord_hero_accent(),
  headlineConnector: m.campaign_discord_hero_connector(),
  subline: m.campaign_discord_hero_subline(),
  loggedOutCta: m.common_action_start_free(),
  loggedInCta: m.common_open_alook(),
} as const

export const DISCORD_ALTERNATIVE_VALUES: readonly LandingValue[] = [
  {
    id: "context",
    title: m.campaign_discord_val_context_title(),
    accent: m.campaign_discord_val_context_accent(),
    description: m.campaign_discord_val_context_desc(),
    bullets: [
      m.campaign_discord_val_context_b1(),
      m.campaign_discord_val_context_b2(),
    ],
    cta: m.campaign_discord_val_context_cta(),
    image: {
      src: "/landing/values/context.webp",
      alt: m.campaign_img_alt_context(),
    },
  },
  {
    id: "flows",
    title: m.campaign_discord_val_flows_title(),
    accent: m.campaign_discord_val_flows_accent(),
    description: m.campaign_discord_val_flows_desc(),
    bullets: [
      m.campaign_discord_val_flows_b1(),
      m.campaign_shared_bullet_bridges(),
      m.campaign_discord_val_flows_b3(),
    ],
    cta: m.campaign_discord_val_flows_cta(),
    image: {
      src: "/landing/values/flows.webp",
      alt: m.campaign_img_alt_flows(),
    },
  },
  {
    id: "attention",
    title: m.campaign_discord_val_attention_title(),
    accent: m.campaign_discord_val_attention_accent(),
    description: m.campaign_discord_val_attention_desc(),
    bullets: [
      m.campaign_discord_val_attention_b1(),
      m.campaign_discord_val_attention_b2(),
      m.campaign_discord_val_attention_b3(),
    ],
    cta: m.home_action_connect_agent(),
    image: {
      src: "/landing/values/attention.webp",
      alt: m.campaign_img_alt_attention(),
    },
  },
]

export const DISCORD_ALTERNATIVE_FAQS: readonly LandingFaqItem[] = [
  {
    question: m.campaign_discord_faq_diff_q(),
    answer: m.campaign_discord_faq_diff_a(),
  },
  {
    question: m.campaign_discord_faq_browser_q(),
    answer: m.campaign_discord_faq_browser_a(),
  },
  {
    question: m.campaign_discord_faq_hosting_q(),
    answer: m.campaign_discord_faq_hosting_a(),
  },
  {
    question: m.campaign_discord_faq_agents_q(),
    answer: m.campaign_discord_faq_agents_a(),
  },
  {
    question: m.campaign_discord_faq_free_q(),
    answer: m.campaign_discord_faq_free_a(),
    link: {
      label: m.campaign_discord_faq_free_link(),
      href: "/pricing",
    },
  },
  {
    question: m.campaign_discord_faq_join_q(),
    answer: m.campaign_discord_faq_join_a(),
  },
  {
    question: m.campaign_discord_faq_oss_q(),
    answer: m.campaign_discord_faq_oss_a(),
    link: {
      label: m.campaign_discord_faq_oss_link(),
      href: "https://github.com/alookai/alook",
    },
  },
]
