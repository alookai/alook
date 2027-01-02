import * as m from "#paraglide/messages"
import type { LandingValue } from "./landing-content"
import type { LandingHeroCtaOverrides } from "./landing-page"
import {
  MULTIPLAYER_AI_HERO,
  MULTIPLAYER_AI_META_DESCRIPTION,
  MULTIPLAYER_AI_META_TITLE,
  MULTIPLAYER_AI_VALUES,
} from "./multiplayer-ai-content"

export type CampaignLandingVariant =
  | "multiplayer-ai"
  | "chatgpt-group-chat"
  | "claude-group-chat"
  | "ai-team-chat"
  | "slack-alternative"

type CampaignLandingContent = {
  path: `/${CampaignLandingVariant}`
  meta: {
    title: string
    description: string
  }
  hero: {
    headlineAccent: string
    headlineMiddle: string
    headlineTail: string
    subline: string
    loggedOutCta: string
    loggedInCta: string
    trustPoints: readonly string[]
  } & LandingHeroCtaOverrides
  demoHeading: {
    lead: string
    accent: string
  }
  values: readonly LandingValue[]
  closing: {
    kicker: string
    headingLead: string
    headingAccent: string
    description: string
  }
}

const VALUE_IMAGES = {
  context: {
    src: "/landing/values/context.webp",
    alt: m.campaign_img_alt_context(),
  },
  attention: {
    src: "/landing/values/attention.webp",
    alt: m.campaign_img_alt_attention(),
  },
  flows: {
    src: "/landing/values/flows.webp",
    alt: m.campaign_img_alt_flows(),
  },
} as const

export const CAMPAIGN_LANDING_PAGES: Record<CampaignLandingVariant, CampaignLandingContent> = {
  "multiplayer-ai": {
    path: "/multiplayer-ai",
    meta: {
      title: MULTIPLAYER_AI_META_TITLE,
      description: MULTIPLAYER_AI_META_DESCRIPTION,
    },
    hero: MULTIPLAYER_AI_HERO,
    demoHeading: {
      lead: m.campaign_multiplayer_demo_lead(),
      accent: m.campaign_multiplayer_demo_accent(),
    },
    values: MULTIPLAYER_AI_VALUES,
    closing: {
      kicker: m.common_action_try_alook(),
      headingLead: m.home_closing_heading_prefix().trim(),
      headingAccent: m.home_closing_heading_accent(),
      description: m.campaign_multiplayer_closing_desc(),
    },
  },
  "chatgpt-group-chat": {
    path: "/chatgpt-group-chat",
    meta: {
      title: m.campaign_chatgpt_meta_title(),
      description: m.campaign_chatgpt_meta_description(),
    },
    hero: {
      headlineAccent: m.campaign_chatgpt_hero_accent(),
      headlineMiddle: m.campaign_chatgpt_hero_middle(),
      headlineTail: m.campaign_shared_hero_tail_agents(),
      subline: m.campaign_chatgpt_hero_subline(),
      loggedOutCta: m.common_action_start_free(),
      loggedInCta: m.common_open_alook(),
      trustPoints: [
        m.campaign_chatgpt_hero_trust_free(),
        m.campaign_chatgpt_hero_trust_codex(),
        m.campaign_chatgpt_hero_trust_invite(),
      ],
      desktopBenefitNote: m.campaign_chatgpt_desktop_benefit(),
      desktopDownloadSurface: "chatgpt_group_chat_host",
      desktopDownloadRef: "chatgpt_group_chat_host",
      webCtaLabel: m.campaign_chatgpt_web_cta(),
      webCtaHref: "/sign-in?ref=chatgpt_group_chat_web",
      webCtaName: "chatgpt_group_chat_web",
      wrapCtaRow: true,
      expectationNote: m.campaign_chatgpt_hero_role_note(),
    },
    demoHeading: {
      lead: m.campaign_chatgpt_demo_lead(),
      accent: m.campaign_chatgpt_demo_accent(),
    },
    values: [
      {
        id: "context",
        title: m.campaign_chatgpt_val_context_title(),
        accent: m.campaign_chatgpt_val_context_accent(),
        description: m.campaign_chatgpt_val_context_desc(),
        bullets: [
          m.campaign_chatgpt_val_context_b1(),
          m.campaign_chatgpt_val_context_b2(),
          m.campaign_chatgpt_val_context_b3(),
        ],
        cta: m.campaign_chatgpt_val_context_cta(),
        image: VALUE_IMAGES.context,
      },
      {
        id: "attention",
        title: m.campaign_chatgpt_val_attention_title(),
        accent: m.campaign_chatgpt_val_attention_accent(),
        description: m.campaign_chatgpt_val_attention_desc(),
        bullets: [
          m.campaign_chatgpt_val_attention_b1(),
          m.campaign_chatgpt_val_attention_b2(),
          m.campaign_shared_bullet_privacy(),
        ],
        bulletLinks: [
          { label: m.campaign_shared_privacy_link(), href: "/security" },
        ],
        cta: m.home_action_connect_agent(),
        image: VALUE_IMAGES.attention,
      },
      {
        id: "flows",
        title: m.campaign_chatgpt_val_flows_title(),
        accent: m.campaign_chatgpt_val_flows_accent(),
        description: m.campaign_chatgpt_val_flows_desc(),
        bullets: [
          m.campaign_chatgpt_val_flows_b1(),
          m.campaign_shared_bullet_bridges(),
          m.campaign_shared_bullet_mobile(),
        ],
        cta: m.common_action_start_free(),
        image: VALUE_IMAGES.flows,
      },
    ],
    closing: {
      kicker: m.common_action_try_alook(),
      headingLead: m.campaign_chatgpt_closing_heading_lead(),
      headingAccent: m.campaign_chatgpt_closing_heading_accent(),
      description: m.campaign_chatgpt_closing_desc(),
    },
  },
  "claude-group-chat": {
    path: "/claude-group-chat",
    meta: {
      title: m.campaign_claude_meta_title(),
      description: m.campaign_claude_meta_description(),
    },
    hero: {
      headlineAccent: m.campaign_claude_hero_accent(),
      headlineMiddle: m.campaign_claude_hero_middle(),
      headlineTail: m.campaign_shared_hero_tail_agents(),
      subline: m.campaign_claude_hero_subline(),
      loggedOutCta: m.common_action_start_free(),
      loggedInCta: m.common_open_alook(),
      trustPoints: [
        m.home_hero_trust_free(),
        m.campaign_claude_hero_trust_keep(),
        m.home_hero_trust_invite(),
      ],
    },
    demoHeading: {
      lead: m.campaign_claude_demo_lead(),
      accent: m.campaign_claude_demo_accent(),
    },
    values: [
      {
        id: "context",
        title: m.campaign_claude_val_context_title(),
        accent: m.campaign_claude_val_context_accent(),
        description: m.campaign_claude_val_context_desc(),
        bullets: [
          m.campaign_shared_bullet_unlimited(),
          m.campaign_claude_val_context_b2(),
          m.campaign_claude_val_context_b3(),
        ],
        cta: m.campaign_claude_val_context_cta(),
        image: VALUE_IMAGES.context,
      },
      {
        id: "attention",
        title: m.campaign_claude_val_attention_title(),
        accent: m.campaign_claude_val_attention_accent(),
        description: m.campaign_claude_val_attention_desc(),
        bullets: [
          m.campaign_claude_val_attention_b1(),
          m.campaign_claude_val_attention_b2(),
          m.campaign_shared_bullet_privacy(),
        ],
        bulletLinks: [
          { label: m.campaign_shared_privacy_link(), href: "/security" },
        ],
        cta: m.campaign_claude_val_attention_cta(),
        image: VALUE_IMAGES.attention,
      },
      {
        id: "flows",
        title: m.campaign_claude_val_flows_title(),
        accent: m.campaign_claude_val_flows_accent(),
        description: m.campaign_claude_val_flows_desc(),
        bullets: [
          m.campaign_claude_val_flows_b1(),
          m.campaign_shared_bullet_bridges(),
          m.campaign_claude_val_flows_b3(),
        ],
        cta: m.common_action_start_free(),
        image: VALUE_IMAGES.flows,
      },
    ],
    closing: {
      kicker: m.common_action_try_alook(),
      headingLead: m.campaign_claude_closing_heading_lead(),
      headingAccent: m.campaign_claude_closing_heading_accent(),
      description: m.campaign_claude_closing_desc(),
    },
  },
  "ai-team-chat": {
    path: "/ai-team-chat",
    meta: {
      title: m.campaign_ai_team_chat_meta_title(),
      description: m.campaign_ai_team_chat_meta_description(),
    },
    hero: {
      headlineAccent: m.campaign_ai_team_chat_hero_accent(),
      headlineMiddle: m.campaign_ai_team_chat_hero_middle(),
      headlineTail: m.campaign_shared_hero_tail_agents(),
      subline: m.campaign_ai_team_chat_hero_subline(),
      loggedOutCta: m.common_action_start_free(),
      loggedInCta: m.common_open_alook(),
      trustPoints: [
        m.home_hero_trust_free(),
        m.home_hero_trust_keep_ai(),
        m.campaign_ai_team_chat_hero_trust_clients(),
      ],
    },
    demoHeading: {
      lead: m.campaign_ai_team_chat_demo_lead(),
      accent: m.campaign_ai_team_chat_demo_accent(),
    },
    values: [
      {
        id: "context",
        title: m.campaign_ai_team_chat_val_context_title(),
        accent: m.campaign_ai_team_chat_val_context_accent(),
        description: m.campaign_ai_team_chat_val_context_desc(),
        bullets: [
          m.campaign_ai_team_chat_val_context_b1(),
          m.campaign_ai_team_chat_val_context_b2(),
          m.campaign_ai_team_chat_val_context_b3(),
        ],
        cta: m.campaign_ai_team_chat_val_context_cta(),
        image: VALUE_IMAGES.context,
      },
      {
        id: "attention",
        title: m.campaign_ai_team_chat_val_attention_title(),
        accent: m.campaign_ai_team_chat_val_attention_accent(),
        description: m.campaign_ai_team_chat_val_attention_desc(),
        bullets: [
          m.campaign_ai_team_chat_val_attention_b1(),
          m.campaign_ai_team_chat_val_attention_b2(),
          m.campaign_shared_bullet_privacy(),
        ],
        bulletLinks: [
          { label: m.campaign_shared_privacy_link(), href: "/security" },
        ],
        cta: m.campaign_ai_team_chat_val_attention_cta(),
        image: VALUE_IMAGES.attention,
      },
      {
        id: "flows",
        title: m.campaign_ai_team_chat_val_flows_title(),
        accent: m.campaign_ai_team_chat_val_flows_accent(),
        description: m.campaign_ai_team_chat_val_flows_desc(),
        bullets: [
          m.campaign_ai_team_chat_val_flows_b1(),
          m.campaign_ai_team_chat_val_flows_b2(),
          m.campaign_shared_bullet_bridges(),
        ],
        cta: m.common_action_start_free(),
        image: VALUE_IMAGES.flows,
      },
    ],
    closing: {
      kicker: m.common_action_try_alook(),
      headingLead: m.campaign_ai_team_chat_closing_heading_lead(),
      headingAccent: m.campaign_ai_team_chat_closing_heading_accent(),
      description: m.campaign_ai_team_chat_closing_desc(),
    },
  },
  "slack-alternative": {
    path: "/slack-alternative",
    meta: {
      title: m.campaign_slack_meta_title(),
      description: m.campaign_slack_meta_description(),
    },
    hero: {
      headlineAccent: m.campaign_slack_hero_accent(),
      headlineMiddle: m.campaign_slack_hero_middle(),
      headlineTail: m.campaign_slack_hero_tail(),
      subline: m.campaign_slack_hero_subline(),
      loggedOutCta: m.common_action_start_free(),
      loggedInCta: m.common_open_alook(),
      trustPoints: [
        m.home_hero_trust_free(),
        m.campaign_slack_hero_trust_history(),
        m.home_hero_trust_invite(),
      ],
    },
    demoHeading: {
      lead: m.campaign_slack_demo_lead(),
      accent: m.campaign_slack_demo_accent(),
    },
    values: [
      {
        id: "context",
        title: m.campaign_slack_val_context_title(),
        accent: m.campaign_slack_val_context_accent(),
        description: m.campaign_slack_val_context_desc(),
        bullets: [
          m.campaign_slack_val_context_b1(),
          m.campaign_slack_val_context_b2(),
          m.campaign_slack_val_context_b3(),
        ],
        cta: m.campaign_slack_val_context_cta(),
        image: VALUE_IMAGES.context,
      },
      {
        id: "attention",
        title: m.campaign_slack_val_attention_title(),
        accent: m.campaign_slack_val_attention_accent(),
        description: m.campaign_slack_val_attention_desc(),
        bullets: [
          m.campaign_slack_val_attention_b1(),
          m.campaign_slack_val_attention_b2(),
          m.campaign_shared_bullet_privacy(),
        ],
        bulletLinks: [
          { label: m.campaign_shared_privacy_link(), href: "/security" },
        ],
        cta: m.campaign_slack_val_attention_cta(),
        image: VALUE_IMAGES.attention,
      },
      {
        id: "flows",
        title: m.campaign_slack_val_flows_title(),
        accent: m.campaign_slack_val_flows_accent(),
        description: m.campaign_slack_val_flows_desc(),
        bullets: [
          m.campaign_slack_val_flows_b1(),
          m.campaign_slack_val_flows_b2(),
          m.campaign_shared_bullet_bridges(),
        ],
        cta: m.common_action_start_free(),
        image: VALUE_IMAGES.flows,
      },
    ],
    closing: {
      kicker: m.common_action_try_alook(),
      headingLead: m.campaign_slack_closing_heading_lead(),
      headingAccent: m.campaign_slack_closing_heading_accent(),
      description: m.campaign_slack_closing_desc(),
    },
  },
}
