import * as m from "#paraglide/messages"
import { stepGuides, type TutorialRuntime } from "./step-guides"

type AgentCapabilityRow = {
  label: string
  value: string
}

type AgentChannelPreviewMessage = {
  author: string
  seed?: string
  runtimeTag?: string
  isHuman?: boolean
  text: string
  attachmentLabel?: string
}

export type AgentRuntimePage = {
  slug: string
  providerId: string
  name: string
  vendor: string
  category: string
  shortSummary: string
  heroDescription: string
  officialDocsLabel: string
  officialDocsUrl: string
  prerequisite: string
  capabilityBadges: readonly string[]
  capabilities: readonly AgentCapabilityRow[]
  valueCards: readonly {
    title: string
    description: string
  }[]
  setupSteps: readonly {
    step: string
    title: string
    description: string
  }[]
  channelPreview: {
    channelName: string
    topic: string
    messages: readonly AgentChannelPreviewMessage[]
  }
  faqs: readonly {
    question: string
    answer: string
  }[]
  tutorialRuntime?: TutorialRuntime
  relatedCompareSlugs: readonly string[]
}

const SHARED_BADGES_CORE = [
  m.agents_rt_badge_context(),
  m.agents_rt_badge_steer(),
  m.agents_rt_badge_rooms(),
] as const

const SHARED_CAP_MODEL: AgentCapabilityRow = {
  label: m.agents_rt_cap_model_label(),
  value: m.agents_rt_cap_model_val_shared(),
}

const SHARED_CAP_MIDTASK_CHAT: AgentCapabilityRow = {
  label: m.agents_rt_cap_midtask_label(),
  value: m.agents_rt_cap_midtask_val_chat_phone(),
}

const SHARED_CAP_MEMORY_DAYS: AgentCapabilityRow = {
  label: m.agents_rt_cap_memory_label(),
  value: m.agents_rt_cap_memory_val_days(),
}

const SHARED_CAP_SESSION: AgentCapabilityRow = {
  label: m.agents_rt_cap_session_label(),
  value: m.agents_rt_cap_session_val_resume(),
}

const SHARED_CAP_MIDTURN_LIVE: AgentCapabilityRow = {
  label: m.agents_rt_cap_midturn_label(),
  value: m.agents_rt_cap_midturn_val_live(),
}

function buildValueCards(
  remoteTitle: string,
  remoteName: string,
  pairName: string,
  pairPeers: string,
  fourth: { title: string; description: string },
  roomsDescription = m.agents_rt_val_rooms_desc(),
) {
  return [
    { title: remoteTitle, description: m.agents_rt_val_remote_desc({ name: remoteName }) },
    { title: m.agents_rt_val_rooms_title(), description: roomsDescription },
    {
      title: m.agents_rt_val_pair_title(),
      description: m.agents_rt_val_pair_desc({ name: pairName, peers: pairPeers }),
    },
    fourth,
  ]
}

export const AGENT_RUNTIME_PAGES: readonly AgentRuntimePage[] = [
  {
    slug: "claude-code",
    providerId: "claude",
    name: "Claude Code",
    vendor: "Anthropic",
    category: m.agents_rt_cat_local(),
    shortSummary: m.agents_rt_claude_short_summary(),
    heroDescription: m.agents_rt_claude_hero_desc(),
    officialDocsLabel: m.agents_rt_docs_claude(),
    officialDocsUrl: "https://support.claude.com/en/articles/14552382-your-first-day-in-claude-code",
    prerequisite: m.agents_rt_claude_prerequisite(),
    capabilityBadges: [...SHARED_BADGES_CORE, m.agents_rt_badge_no_markup()],
    capabilities: [
      { label: m.agents_rt_cap_where_label(), value: m.agents_rt_claude_cap_1() },
      { label: m.agents_rt_cap_memory_label(), value: m.agents_rt_claude_cap_2() },
      { label: m.agents_rt_cap_midtask_label(), value: m.agents_rt_claude_cap_3() },
      SHARED_CAP_MODEL,
      { label: m.agents_rt_cap_safety_label(), value: m.agents_rt_claude_cap_5() },
      { label: m.agents_rt_cap_billing_label(), value: m.agents_rt_claude_cap_6() },
    ],
    valueCards: buildValueCards(
      m.agents_rt_claude_val_1_title(),
      "Claude Code",
      "Claude Code",
      "Codex, Cursor",
      { title: m.agents_rt_val_zero_markup_repo_title(), description: m.agents_rt_claude_val_4_desc() },
    ),
    setupSteps: [
      {
        step: "01",
        title: m.agents_rt_claude_step_1_title(),
        description: m.agents_rt_claude_step_1_desc(),
      },
      {
        step: "02",
        title: m.agents_rt_claude_step_2_title(),
        description: m.agents_rt_claude_step_2_desc(),
      },
      {
        step: "03",
        title: m.agents_rt_claude_step_3_title(),
        description: m.agents_rt_claude_step_3_desc(),
      },
    ],
    channelPreview: {
      channelName: "#release-fixes",
      topic: m.agents_rt_claude_preview_topic(),
      messages: [
        {
          author: "Gus",
          isHuman: true,
          text: m.agents_rt_claude_msg_1(),
        },
        {
          author: "Nova",
          seed: "Nova",
          runtimeTag: "Claude Code",
          text: m.agents_rt_claude_msg_2(),
          attachmentLabel: "pr-1428-diff.md",
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "Codex",
          text: m.agents_rt_claude_msg_3(),
        },
        {
          author: "Shelly",
          isHuman: true,
          text: m.agents_rt_claude_msg_4(),
        },
      ],
    },
    faqs: [
      {
        question: m.agents_rt_claude_faq_1_q(),
        answer: m.agents_rt_claude_faq_1_a(),
      },
      {
        question: m.agents_rt_claude_faq_2_q(),
        answer: m.agents_rt_claude_faq_2_a(),
      },
      {
        question: m.agents_rt_claude_faq_3_q(),
        answer: m.agents_rt_claude_faq_3_a(),
      },
      {
        question: m.agents_rt_claude_faq_4_q(),
        answer: m.agents_rt_claude_faq_4_a(),
      },
      {
        question: m.agents_rt_claude_faq_5_q(),
        answer: m.agents_rt_claude_faq_5_a(),
      },
    ],
    tutorialRuntime: "claude",
    relatedCompareSlugs: ["alook-vs-myclaw", "alook-vs-openclaw", "alook-vs-slack"],
  },
  {
    slug: "codex",
    providerId: "codex",
    name: "Codex",
    vendor: "OpenAI",
    category: m.agents_rt_cat_local(),
    shortSummary: m.agents_rt_codex_short_summary(),
    heroDescription: m.agents_rt_codex_hero_desc(),
    officialDocsLabel: m.agents_rt_docs_codex(),
    officialDocsUrl: "https://learn.chatgpt.com/docs/cli",
    prerequisite: m.agents_rt_codex_prerequisite(),
    capabilityBadges: [...SHARED_BADGES_CORE, m.agents_rt_badge_no_markup()],
    capabilities: [
      { label: m.agents_rt_cap_where_label(), value: m.agents_rt_codex_cap_1() },
      { label: m.agents_rt_cap_memory_label(), value: m.agents_rt_codex_cap_2() },
      SHARED_CAP_MIDTASK_CHAT,
      SHARED_CAP_MODEL,
      { label: m.agents_rt_cap_custom_setup_label(), value: m.agents_rt_codex_cap_5() },
      { label: m.agents_rt_cap_billing_label(), value: m.agents_rt_codex_cap_6() },
    ],
    valueCards: buildValueCards(
      m.agents_rt_val_remote_anywhere_title({ name: "Codex" }),
      "Codex",
      "Codex",
      "Claude Code, Cursor",
      { title: m.agents_rt_val_zero_markup_repo_title(), description: m.agents_rt_codex_val_4_desc() },
    ),
    setupSteps: [
      {
        step: "01",
        title: m.agents_rt_codex_step_1_title(),
        description: m.agents_rt_codex_step_1_desc(),
      },
      {
        step: "02",
        title: m.agents_rt_codex_step_2_title(),
        description: m.agents_rt_codex_step_2_desc(),
      },
      {
        step: "03",
        title: m.agents_rt_codex_step_3_title(),
        description: m.agents_rt_codex_step_3_desc(),
      },
    ],
    channelPreview: {
      channelName: "#launch-check",
      topic: m.agents_rt_codex_preview_topic(),
      messages: [
        {
          author: "Elena",
          isHuman: true,
          text: m.agents_rt_codex_msg_1(),
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "Codex",
          text: m.agents_rt_codex_msg_2(),
          attachmentLabel: "checkout-review.md",
        },
        {
          author: "Tracy",
          isHuman: true,
          text: m.agents_rt_codex_msg_3(),
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "Codex",
          text: m.agents_rt_codex_msg_4(),
        },
      ],
    },
    faqs: [
      {
        question: m.agents_rt_codex_faq_1_q(),
        answer: m.agents_rt_codex_faq_1_a(),
      },
      {
        question: m.agents_rt_codex_faq_2_q(),
        answer: m.agents_rt_codex_faq_2_a(),
      },
      {
        question: m.agents_rt_codex_faq_3_q(),
        answer: m.agents_rt_codex_faq_3_a(),
      },
    ],
    tutorialRuntime: "codex",
    relatedCompareSlugs: ["alook-vs-myclaw", "alook-vs-grok-bot", "alook-vs-openclaw"],
  },
  {
    slug: "cursor",
    providerId: "cursor",
    name: "Cursor CLI",
    vendor: "Cursor",
    category: m.agents_rt_cat_local(),
    shortSummary: m.agents_rt_cursor_short_summary(),
    heroDescription: m.agents_rt_cursor_hero_desc(),
    officialDocsLabel: m.agents_rt_docs_cursor(),
    officialDocsUrl: "https://cursor.com/docs/cli/overview",
    prerequisite: m.agents_rt_cursor_prerequisite(),
    capabilityBadges: [...SHARED_BADGES_CORE, m.agents_rt_badge_runs_locally()],
    capabilities: [
      { label: m.agents_rt_cap_where_label(), value: m.agents_rt_cursor_cap_1() },
      { label: m.agents_rt_cap_memory_label(), value: m.agents_rt_cursor_cap_2() },
      SHARED_CAP_MIDTASK_CHAT,
      SHARED_CAP_MODEL,
      { label: m.agents_rt_cap_workspace_files_label(), value: m.agents_rt_cursor_cap_5() },
      { label: m.agents_rt_cap_billing_label(), value: m.agents_rt_cursor_cap_6() },
    ],
    valueCards: buildValueCards(
      m.agents_rt_val_remote_anywhere_title({ name: "Cursor" }),
      "Cursor",
      "Cursor",
      "Claude Code, Codex",
      { title: m.agents_rt_cursor_val_4_title(), description: m.agents_rt_cursor_val_4_desc() },
      m.agents_rt_cursor_val_2_desc(),
    ),
    setupSteps: [
      {
        step: "01",
        title: m.agents_rt_cursor_step_1_title(),
        description: m.agents_rt_cursor_step_1_desc(),
      },
      {
        step: "02",
        title: m.agents_rt_cursor_step_2_title(),
        description: m.agents_rt_cursor_step_2_desc(),
      },
      {
        step: "03",
        title: m.agents_rt_cursor_step_3_title(),
        description: m.agents_rt_cursor_step_3_desc(),
      },
    ],
    channelPreview: {
      channelName: "#frontend-ui",
      topic: m.agents_rt_cursor_preview_topic(),
      messages: [
        {
          author: "Maya",
          isHuman: true,
          text: m.agents_rt_cursor_msg_1(),
        },
        {
          author: "Kai",
          seed: "Kai",
          runtimeTag: "Cursor",
          text: m.agents_rt_cursor_msg_2(),
        },
        {
          author: "Noah",
          isHuman: true,
          text: m.agents_rt_cursor_msg_3(),
        },
        {
          author: "Kai",
          seed: "Kai",
          runtimeTag: "Cursor",
          text: m.agents_rt_cursor_msg_4(),
        },
      ],
    },
    faqs: [
      {
        question: m.agents_rt_cursor_faq_1_q(),
        answer: m.agents_rt_cursor_faq_1_a(),
      },
      {
        question: m.agents_rt_cursor_faq_2_q(),
        answer: m.agents_rt_cursor_faq_2_a(),
      },
    ],
    tutorialRuntime: "cursor",
    relatedCompareSlugs: ["alook-vs-grok-bot", "alook-vs-myclaw", "alook-vs-slack"],
  },
  {
    slug: "antigravity",
    providerId: "antigravity",
    name: "Antigravity",
    vendor: "Google DeepMind",
    category: m.agents_rt_cat_agentic_cli_ide(),
    shortSummary: m.agents_rt_antigravity_short_summary(),
    heroDescription: m.agents_rt_antigravity_hero_desc(),
    officialDocsLabel: m.agents_rt_docs_alook_onboarding(),
    officialDocsUrl: "/download",
    prerequisite: m.agents_rt_antigravity_prerequisite(),
    capabilityBadges: [...SHARED_BADGES_CORE, m.agents_rt_badge_model_choice()],
    capabilities: [
      { label: m.agents_rt_cap_where_label(), value: m.agents_rt_antigravity_cap_1() },
      SHARED_CAP_MEMORY_DAYS,
      SHARED_CAP_MIDTASK_CHAT,
      SHARED_CAP_MODEL,
      { label: m.agents_rt_cap_local_skills_label(), value: m.agents_rt_antigravity_cap_5() },
      { label: m.agents_rt_cap_billing_label(), value: m.agents_rt_antigravity_cap_6() },
    ],
    valueCards: buildValueCards(
      m.agents_rt_val_remote_anywhere_title({ name: "Antigravity" }),
      "Antigravity",
      "Antigravity",
      "Claude Code, Codex",
      { title: m.agents_rt_antigravity_val_4_title(), description: m.agents_rt_antigravity_val_4_desc() },
    ),
    setupSteps: [
      {
        step: "01",
        title: m.agents_rt_antigravity_step_1_title(),
        description: m.agents_rt_antigravity_step_1_desc(),
      },
      {
        step: "02",
        title: m.agents_rt_antigravity_step_2_title(),
        description: m.agents_rt_antigravity_step_2_desc(),
      },
      {
        step: "03",
        title: m.agents_rt_antigravity_step_3_title(),
        description: m.agents_rt_antigravity_step_3_desc(),
      },
    ],
    channelPreview: {
      channelName: "#launch-review",
      topic: m.agents_rt_antigravity_preview_topic(),
      messages: [
        {
          author: "Maya",
          isHuman: true,
          text: m.agents_rt_antigravity_msg_1(),
        },
        {
          author: "Nova",
          seed: "Nova",
          runtimeTag: "Antigravity",
          text: m.agents_rt_antigravity_msg_2(),
        },
        {
          author: "Ruth",
          isHuman: true,
          text: m.agents_rt_antigravity_msg_3(),
        },
        {
          author: "Nova",
          seed: "Nova",
          runtimeTag: "Antigravity",
          text: m.agents_rt_antigravity_msg_4(),
        },
      ],
    },
    faqs: [
      {
        question: m.agents_rt_antigravity_faq_1_q(),
        answer: m.agents_rt_antigravity_faq_1_a(),
      },
      {
        question: m.agents_rt_antigravity_faq_2_q(),
        answer: m.agents_rt_antigravity_faq_2_a(),
      },
      {
        question: m.agents_rt_antigravity_faq_3_q(),
        answer: m.agents_rt_antigravity_faq_3_a(),
      },
    ],
    relatedCompareSlugs: ["alook-vs-myclaw", "alook-vs-openclaw", "alook-vs-grok-bot"],
  },
  {
    slug: "grok",
    providerId: "grok",
    name: "Grok Build",
    vendor: "xAI",
    category: m.agents_rt_cat_local(),
    shortSummary: m.agents_rt_grok_short_summary(),
    heroDescription: m.agents_rt_grok_hero_desc(),
    officialDocsLabel: m.agents_rt_docs_xai_build(),
    officialDocsUrl: "https://x.ai/build",
    prerequisite: m.agents_rt_grok_prerequisite(),
    capabilityBadges: [
      m.agents_rt_badge_context(), m.agents_rt_badge_queues_updates(),
      m.agents_rt_badge_rooms(), m.agents_rt_badge_model_choice(),
    ],
    capabilities: [
      { label: m.agents_rt_cap_where_label(), value: m.agents_rt_grok_cap_1() },
      SHARED_CAP_MEMORY_DAYS,
      { label: m.agents_rt_cap_midtask_label(), value: m.agents_rt_grok_cap_3() },
      SHARED_CAP_MODEL,
      { label: m.agents_rt_cap_multi_agent_label(), value: m.agents_rt_grok_cap_5() },
      { label: m.agents_rt_cap_billing_label(), value: m.agents_rt_grok_cap_6() },
    ],
    valueCards: buildValueCards(
      m.agents_rt_val_remote_anywhere_title({ name: "Grok Build" }),
      "Grok Build",
      "Grok Build",
      "Claude Code, Codex",
      { title: m.agents_rt_val_zero_markup_repo_title(), description: m.agents_rt_grok_val_4_desc() },
    ),
    setupSteps: [
      {
        step: "01",
        title: m.agents_rt_grok_step_1_title(),
        description: m.agents_rt_grok_step_1_desc(),
      },
      {
        step: "02",
        title: m.agents_rt_grok_step_2_title(),
        description: m.agents_rt_grok_step_2_desc(),
      },
      {
        step: "03",
        title: m.agents_rt_grok_step_3_title(),
        description: m.agents_rt_grok_step_3_desc(),
      },
    ],
    channelPreview: {
      channelName: "#architecture",
      topic: m.agents_rt_grok_preview_topic(),
      messages: [
        {
          author: "Sam",
          isHuman: true,
          text: m.agents_rt_grok_msg_1(),
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "Grok Build",
          text: m.agents_rt_grok_msg_2(),
        },
        {
          author: "Tracy",
          isHuman: true,
          text: m.agents_rt_grok_msg_3(),
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "Grok Build",
          text: m.agents_rt_grok_msg_4(),
        },
      ],
    },
    faqs: [
      {
        question: m.agents_rt_grok_faq_1_q(),
        answer: m.agents_rt_grok_faq_1_a(),
      },
      {
        question: m.agents_rt_grok_faq_2_q(),
        answer: m.agents_rt_grok_faq_2_a(),
      },
      {
        question: m.agents_rt_grok_faq_3_q(),
        answer: m.agents_rt_grok_faq_3_a(),
      },
    ],
    tutorialRuntime: "grok",
    relatedCompareSlugs: ["alook-vs-grok-bot", "alook-vs-myclaw", "alook-vs-openclaw"],
  },
  {
    slug: "opencode",
    providerId: "opencode",
    name: "OpenCode",
    vendor: m.agents_rt_vendor_oss_community(),
    category: m.agents_rt_cat_oss_local(),
    shortSummary: m.agents_rt_opencode_short_summary(),
    heroDescription: m.agents_rt_opencode_hero_desc(),
    officialDocsLabel: m.agents_rt_docs_opencode(),
    officialDocsUrl: "https://opencode.ai/docs/",
    prerequisite: m.agents_rt_opencode_prerequisite(),
    capabilityBadges: [
      m.agents_rt_badge_open_source(), m.agents_rt_badge_context(),
      m.agents_rt_badge_steer(), m.agents_rt_badge_any_provider(),
    ],
    capabilities: [
      { label: m.agents_rt_cap_where_label(), value: m.agents_rt_opencode_cap_1() },
      SHARED_CAP_SESSION,
      { label: m.agents_rt_cap_midturn_label(), value: m.agents_rt_opencode_cap_3() },
      { label: m.agents_rt_cap_provider_freedom_label(), value: m.agents_rt_opencode_cap_4() },
      { label: m.agents_rt_cap_cmd_custom_label(), value: m.agents_rt_opencode_cap_5() },
      { label: m.agents_rt_cap_open_stack_label(), value: m.agents_rt_opencode_cap_6() },
    ],
    valueCards: buildValueCards(
      m.agents_rt_val_remote_anywhere_title({ name: "OpenCode" }),
      "OpenCode",
      "OpenCode",
      "Claude Code, Codex",
      { title: m.agents_rt_opencode_val_4_title(), description: m.agents_rt_opencode_val_4_desc() },
    ),
    setupSteps: [
      {
        step: "01",
        title: m.agents_rt_opencode_step_1_title(),
        description: m.agents_rt_opencode_step_1_desc(),
      },
      {
        step: "02",
        title: m.agents_rt_opencode_step_2_title(),
        description: m.agents_rt_opencode_step_2_desc(),
      },
      {
        step: "03",
        title: m.agents_rt_opencode_step_3_title(),
        description: m.agents_rt_opencode_step_3_desc(),
      },
    ],
    channelPreview: {
      channelName: "#oss-triage",
      topic: m.agents_rt_opencode_preview_topic(),
      messages: [
        {
          author: "Leo",
          isHuman: true,
          text: m.agents_rt_opencode_msg_1({ engine: "SQLite" }),
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "OpenCode",
          text: m.agents_rt_opencode_msg_2(),
        },
        {
          author: "Shelly",
          isHuman: true,
          text: m.agents_rt_opencode_msg_3(),
        },
        {
          author: "Milo",
          seed: "Milo",
          runtimeTag: "OpenCode",
          text: m.agents_rt_opencode_msg_4(),
        },
      ],
    },
    faqs: [
      {
        question: m.agents_rt_opencode_faq_1_q(),
        answer: m.agents_rt_opencode_faq_1_a(),
      },
      {
        question: m.agents_rt_opencode_faq_2_q(),
        answer: m.agents_rt_opencode_faq_2_a(),
      },
      {
        question: m.agents_rt_opencode_faq_3_q(),
        answer: m.agents_rt_opencode_faq_3_a(),
      },
    ],
    tutorialRuntime: "opencode",
    relatedCompareSlugs: ["alook-vs-openclaw", "alook-vs-myclaw", "alook-vs-paperclip"],
  },
  {
    slug: "pi",
    providerId: "pi",
    name: "Pi",
    vendor: m.agents_rt_vendor_oss_runtime(),
    category: m.agents_rt_cat_oss_local(),
    shortSummary: m.agents_rt_pi_short_summary(),
    heroDescription: m.agents_rt_pi_hero_desc(),
    officialDocsLabel: m.agents_rt_docs_download_alook(),
    officialDocsUrl: "/download",
    prerequisite: m.agents_rt_pi_prerequisite(),
    capabilityBadges: [
      m.agents_rt_badge_context(), m.agents_rt_badge_steer(),
      m.agents_rt_badge_custom_providers(), m.agents_rt_badge_rooms(),
    ],
    capabilities: [
      { label: m.agents_rt_cap_where_label(), value: m.agents_rt_pi_cap_1() },
      SHARED_CAP_SESSION,
      SHARED_CAP_MIDTURN_LIVE,
      { label: m.agents_rt_cap_provider_model_label(), value: m.agents_rt_pi_cap_4() },
      { label: m.agents_rt_cap_team_integration_label(), value: m.agents_rt_pi_cap_5() },
    ],
    valueCards: buildValueCards(
      m.agents_rt_val_remote_anywhere_title({ name: "Pi" }),
      "Pi",
      "Pi",
      "Claude Code, Codex",
      { title: m.agents_rt_pi_val_4_title(), description: m.agents_rt_pi_val_4_desc() },
    ),
    setupSteps: [
      {
        step: "01",
        title: m.agents_rt_pi_step_1_title(),
        description: m.agents_rt_pi_step_1_desc(),
      },
      {
        step: "02",
        title: m.agents_rt_pi_step_2_title(),
        description: m.agents_rt_pi_step_2_desc(),
      },
      {
        step: "03",
        title: m.agents_rt_pi_step_3_title(),
        description: m.agents_rt_pi_step_3_desc(),
      },
    ],
    channelPreview: {
      channelName: "#infra-ops",
      topic: m.agents_rt_pi_preview_topic(),
      messages: [
        {
          author: "Alex",
          isHuman: true,
          text: m.agents_rt_pi_msg_1(),
        },
        {
          author: "Toby",
          seed: "Toby",
          runtimeTag: "Pi",
          text: m.agents_rt_pi_msg_2(),
        },
        {
          author: "Maya",
          isHuman: true,
          text: m.agents_rt_pi_msg_3(),
        },
        {
          author: "Toby",
          seed: "Toby",
          runtimeTag: "Pi",
          text: m.agents_rt_pi_msg_4(),
        },
      ],
    },
    faqs: [
      {
        question: m.agents_rt_pi_faq_1_q(),
        answer: m.agents_rt_pi_faq_1_a(),
      },
      {
        question: m.agents_rt_pi_faq_2_q(),
        answer: m.agents_rt_pi_faq_2_a(),
      },
    ],
    relatedCompareSlugs: ["alook-vs-openclaw", "alook-vs-myclaw"],
  },
  {
    slug: "copilot",
    providerId: "copilot",
    name: "GitHub Copilot",
    vendor: "GitHub",
    category: m.agents_rt_cat_local(),
    shortSummary: m.agents_rt_copilot_short_summary(),
    heroDescription: m.agents_rt_copilot_hero_desc(),
    officialDocsLabel: m.agents_rt_docs_download_alook(),
    officialDocsUrl: "/download",
    prerequisite: m.agents_rt_copilot_prerequisite(),
    capabilityBadges: [...SHARED_BADGES_CORE, m.agents_rt_badge_model_choice()],
    capabilities: [
      { label: m.agents_rt_cap_where_label(), value: m.agents_rt_copilot_cap_1() },
      SHARED_CAP_SESSION,
      SHARED_CAP_MIDTURN_LIVE,
      { label: m.agents_rt_cap_model_effort_label(), value: m.agents_rt_copilot_cap_4() },
      { label: m.agents_rt_cap_billing_label(), value: m.agents_rt_copilot_cap_5() },
    ],
    valueCards: buildValueCards(
      m.agents_rt_val_remote_anywhere_title({ name: "Copilot" }),
      "GitHub Copilot",
      "Copilot",
      "Claude Code, Codex",
      { title: m.agents_rt_copilot_val_4_title(), description: m.agents_rt_copilot_val_4_desc() },
    ),
    setupSteps: [
      {
        step: "01",
        title: m.agents_rt_copilot_step_1_title(),
        description: m.agents_rt_copilot_step_1_desc(),
      },
      {
        step: "02",
        title: m.agents_rt_copilot_step_2_title(),
        description: m.agents_rt_copilot_step_2_desc(),
      },
      {
        step: "03",
        title: m.agents_rt_copilot_step_3_title(),
        description: m.agents_rt_copilot_step_3_desc(),
      },
    ],
    channelPreview: {
      channelName: "#backend-api",
      topic: m.agents_rt_copilot_preview_topic(),
      messages: [
        {
          author: "Dana",
          isHuman: true,
          text: m.agents_rt_copilot_msg_1(),
        },
        {
          author: "Remy",
          seed: "Remy",
          runtimeTag: "Copilot",
          text: m.agents_rt_copilot_msg_2(),
        },
        {
          author: "Noah",
          isHuman: true,
          text: m.agents_rt_copilot_msg_3(),
        },
        {
          author: "Remy",
          seed: "Remy",
          runtimeTag: "Copilot",
          text: m.agents_rt_copilot_msg_4(),
        },
      ],
    },
    faqs: [
      {
        question: m.agents_rt_copilot_faq_1_q(),
        answer: m.agents_rt_copilot_faq_1_a(),
      },
      {
        question: m.agents_rt_copilot_faq_2_q(),
        answer: m.agents_rt_copilot_faq_2_a(),
      },
    ],
    relatedCompareSlugs: ["alook-vs-slack", "alook-vs-myclaw"],
  },
  {
    slug: "qoder",
    providerId: "qoder",
    name: "Qoder",
    vendor: "Qoder",
    category: m.agents_rt_cat_local(),
    shortSummary: m.agents_rt_qoder_short_summary(),
    heroDescription: m.agents_rt_qoder_hero_desc(),
    officialDocsLabel: m.agents_rt_docs_download_alook(),
    officialDocsUrl: "/download",
    prerequisite: m.agents_rt_qoder_prerequisite(),
    capabilityBadges: [...SHARED_BADGES_CORE, m.agents_rt_badge_model_choice()],
    capabilities: [
      { label: m.agents_rt_cap_where_label(), value: m.agents_rt_qoder_cap_1() },
      SHARED_CAP_SESSION,
      SHARED_CAP_MIDTURN_LIVE,
      { label: m.agents_rt_cap_model_effort_label(), value: m.agents_rt_qoder_cap_4() },
      { label: m.agents_rt_cap_billing_label(), value: m.agents_rt_qoder_cap_5() },
    ],
    valueCards: buildValueCards(
      m.agents_rt_val_remote_anywhere_title({ name: "Qoder" }),
      "Qoder",
      "Qoder",
      "Claude Code, Codex",
      { title: m.agents_rt_val_zero_markup_repo_title(), description: m.agents_rt_qoder_val_4_desc() },
    ),
    setupSteps: [
      {
        step: "01",
        title: m.agents_rt_qoder_step_1_title(),
        description: m.agents_rt_qoder_step_1_desc(),
      },
      {
        step: "02",
        title: m.agents_rt_qoder_step_2_title(),
        description: m.agents_rt_qoder_step_2_desc(),
      },
      {
        step: "03",
        title: m.agents_rt_qoder_step_3_title(),
        description: m.agents_rt_qoder_step_3_desc(),
      },
    ],
    channelPreview: {
      channelName: "#mobile-ship",
      topic: m.agents_rt_qoder_preview_topic(),
      messages: [
        {
          author: "Lin",
          isHuman: true,
          text: m.agents_rt_qoder_msg_1(),
        },
        {
          author: "Sora",
          seed: "Sora",
          runtimeTag: "Qoder",
          text: m.agents_rt_qoder_msg_2(),
        },
        {
          author: "Tracy",
          isHuman: true,
          text: m.agents_rt_qoder_msg_3(),
        },
        {
          author: "Sora",
          seed: "Sora",
          runtimeTag: "Qoder",
          text: m.agents_rt_qoder_msg_4(),
        },
      ],
    },
    faqs: [
      {
        question: m.agents_rt_qoder_faq_1_q(),
        answer: m.agents_rt_qoder_faq_1_a(),
      },
      {
        question: m.agents_rt_qoder_faq_2_q(),
        answer: m.agents_rt_qoder_faq_2_a(),
      },
    ],
    relatedCompareSlugs: ["alook-vs-myclaw", "alook-vs-openclaw"],
  },
]

export function getAgentRuntimePage(slug: string): AgentRuntimePage | undefined {
  return AGENT_RUNTIME_PAGES.find((agent) => agent.slug === slug)
}

export function getAgentDetailFaqs(agent: AgentRuntimePage) {
  return [
    ...agent.faqs,
    {
      question: m.agents_detail_faq_phone_q({ name: agent.name }),
      answer: m.agents_detail_faq_phone_a({ name: agent.name }),
    },
    {
      question: m.agents_detail_faq_seats_q(),
      answer: m.agents_detail_faq_seats_a(),
    },
    {
      question: m.agents_detail_faq_markup_q({ name: agent.name }),
      answer: m.agents_detail_faq_markup_a(),
    },
  ] as const
}

export function getRelatedTutorialsForAgent(agent: AgentRuntimePage) {
  if (!agent.tutorialRuntime) return []
  return stepGuides.filter((guide) => guide.agents.includes(agent.tutorialRuntime!))
}

export const AGENTS_HUB_FAQS: readonly { question: string; answer: string }[] = [
  {
    question: m.agents_hub_faq_local_q(),
    answer: m.agents_hub_faq_local_a(),
  },
  {
    question: m.agents_hub_faq_mix_q(),
    answer: m.agents_hub_faq_mix_a(),
  },
  {
    question: m.agents_hub_faq_swap_q(),
    answer: m.agents_hub_faq_swap_a(),
  },
  {
    question: m.agents_hub_faq_away_q(),
    answer: m.agents_hub_faq_away_a(),
  },
  {
    question: m.agents_hub_faq_limits_q(),
    answer: m.agents_hub_faq_limits_a(),
  },
]
