import * as m from "#paraglide/messages"
import { LANDING_HERO, type LandingValue } from "./landing-content"

export const MULTIPLAYER_AI_META_TITLE = m.campaign_multiplayer_meta_title()

export const MULTIPLAYER_AI_META_DESCRIPTION = m.campaign_multiplayer_meta_description()

export const MULTIPLAYER_AI_HERO = {
  headlineAccent: m.nav_multiplayer_ai(),
  headlineMiddle: m.campaign_multiplayer_hero_middle(),
  headlineTail: m.campaign_multiplayer_hero_tail(),
  subline: m.campaign_multiplayer_hero_subline(),
  loggedOutCta: m.common_action_start_free(),
  loggedInCta: m.common_open_alook(),
  trustPoints: LANDING_HERO.trustPoints,
  desktopBenefitNote: m.campaign_multiplayer_desktop_benefit(),
  desktopDownloadSurface: "multiplayer_ai_host",
  desktopDownloadRef: "multiplayer_ai_host",
  webCtaLabel: m.campaign_multiplayer_web_cta(),
  webCtaHref: "/sign-in?ref=multiplayer_ai_web",
  webCtaName: "multiplayer_ai_web",
  wrapCtaRow: true,
  expectationNote: m.campaign_multiplayer_hero_role_note(),
} as const

export const MULTIPLAYER_AI_VALUES: readonly LandingValue[] = [
  {
    id: "context",
    title: m.campaign_multiplayer_val_context_title(),
    accent: m.campaign_multiplayer_val_context_accent(),
    description: m.campaign_multiplayer_val_context_desc(),
    bullets: [
      m.campaign_shared_bullet_unlimited(),
      m.campaign_multiplayer_val_context_b2(),
      m.campaign_multiplayer_val_context_b3(),
    ],
    cta: m.campaign_multiplayer_val_context_cta(),
    image: {
      src: "/landing/values/context.webp",
      alt: m.campaign_img_alt_context(),
    },
  },
  {
    id: "attention",
    title: m.campaign_multiplayer_val_attention_title(),
    accent: m.campaign_multiplayer_val_attention_accent(),
    description: m.campaign_multiplayer_val_attention_desc(),
    bullets: [
      m.campaign_multiplayer_val_attention_b1(),
      m.campaign_multiplayer_val_attention_b2(),
      m.campaign_shared_bullet_privacy(),
    ],
    bulletLinks: [
      { label: m.campaign_shared_privacy_link(), href: "/security" },
    ],
    cta: m.home_action_connect_agent(),
    image: {
      src: "/landing/values/attention.webp",
      alt: m.campaign_img_alt_attention(),
    },
  },
  {
    id: "flows",
    title: m.campaign_multiplayer_val_flows_title(),
    accent: m.campaign_claude_val_flows_accent(),
    description: m.campaign_multiplayer_val_flows_desc(),
    bullets: [
      m.campaign_multiplayer_val_flows_b1(),
      m.campaign_shared_bullet_bridges(),
      m.campaign_shared_bullet_mobile(),
    ],
    cta: m.common_action_start_free(),
    image: {
      src: "/landing/values/flows.webp",
      alt: m.campaign_img_alt_flows(),
    },
  },
]
