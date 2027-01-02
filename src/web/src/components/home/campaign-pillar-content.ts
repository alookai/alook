import * as m from "#paraglide/messages"
import {
  AI_TEAM_CHAT_PILLAR,
  SLACK_ALTERNATIVE_PILLAR,
} from "./campaign-pillar-batch1-content"
import { DISCORD_ALTERNATIVE_FAQS } from "./discord-alternative-content"
import type { LandingFaqItem } from "./homepage-faq"
import type { CampaignLandingVariant } from "./campaign-landing-content"

const CAMPAIGN_PILLAR_LAST_MODIFIED = "2026-12-21"
const GEO_BATCH1_PILLAR_LAST_MODIFIED = "2026-12-29"
const MULTIPLAYER_AI_PILLAR_LAST_MODIFIED = "2027-01-01"
const CHATGPT_GROUP_CHAT_PILLAR_LAST_MODIFIED = "2027-01-02"

type CampaignComparisonRow = {
  readonly factor: string
  readonly cells: readonly [string, string, string]
}

type CampaignWorkflowItem = {
  readonly index: string
  readonly title: string
  readonly summary: string
  readonly detail: string
}

type CampaignDecisionColumn = {
  readonly tag: string
  readonly heading: string
  readonly summary: string
  readonly points: readonly string[]
}

type CampaignSetupStep = {
  readonly step: string
  readonly title: string
  readonly detail: string
}

export type CampaignRelatedGuide = {
  readonly href: string
  readonly title: string
  readonly summary: string
  readonly kind: string
  readonly crossZone: boolean
}

export type CampaignPillarContent = {
  readonly lastModified: string
  readonly breadcrumbLabel: string
  readonly opener: {
    readonly eyebrow: string
    readonly heading: string
    readonly directAnswer: string
    readonly paragraphs: readonly string[]
  }
  readonly comparison: {
    readonly eyebrow: string
    readonly heading: string
    readonly lead: string
    readonly columns: readonly [string, string, string, string]
    readonly highlightColumnIndex: number
    readonly rows: readonly CampaignComparisonRow[]
    readonly boundaryNote: string
  }
  readonly workflows: {
    readonly eyebrow: string
    readonly heading: string
    readonly lead: string
    readonly items: readonly CampaignWorkflowItem[]
  }
  readonly setupStepsFirst?: boolean
  readonly setupSteps?: {
    readonly eyebrow: string
    readonly heading: string
    readonly lead: string
    readonly steps: readonly CampaignSetupStep[]
    readonly notes: readonly string[]
  }
  readonly decisionSplit: {
    readonly eyebrow: string
    readonly heading: string
    readonly lead: string
    readonly left: CampaignDecisionColumn
    readonly right: CampaignDecisionColumn
  }
  readonly relatedGuides: {
    readonly eyebrow: string
    readonly heading: string
    readonly items: readonly CampaignRelatedGuide[]
  }
  readonly faq: {
    readonly kicker: string
    readonly headingLead: string
    readonly headingAccent: string
    readonly description: string
    readonly items: readonly LandingFaqItem[]
  }
}

const MULTIPLAYER_AI_PILLAR: CampaignPillarContent = {
  lastModified: MULTIPLAYER_AI_PILLAR_LAST_MODIFIED,
  breadcrumbLabel: m.nav_multiplayer_ai(),
  opener: {
    eyebrow: m.campaign_multiplayer_pillar_opener_eyebrow(),
    heading: m.campaign_multiplayer_pillar_opener_heading(),
    directAnswer: m.campaign_multiplayer_pillar_opener_direct_answer(),
    paragraphs: [
      m.campaign_multiplayer_pillar_opener_p1(),
      m.campaign_multiplayer_pillar_opener_p2(),
      m.campaign_multiplayer_pillar_opener_p3(),
    ],
  },
  comparison: {
    eyebrow: m.campaign_multiplayer_pillar_cmp_eyebrow(),
    heading: m.campaign_multiplayer_pillar_cmp_heading(),
    lead: m.campaign_multiplayer_pillar_cmp_lead(),
    columns: [
      m.campaign_multiplayer_pillar_cmp_col_1(),
      m.campaign_multiplayer_pillar_cmp_col_2(),
      m.campaign_multiplayer_pillar_cmp_col_3(),
      m.campaign_multiplayer_pillar_cmp_col_4(),
    ],
    highlightColumnIndex: 2,
    rows: [
      {
        factor: m.campaign_multiplayer_pillar_cmp_r1_factor(),
        cells: [
          m.campaign_multiplayer_pillar_cmp_r1_c1(),
          m.campaign_multiplayer_pillar_cmp_r1_c2(),
          m.campaign_multiplayer_pillar_cmp_r1_c3(),
        ],
      },
      {
        factor: m.campaign_multiplayer_pillar_cmp_r2_factor(),
        cells: [
          m.campaign_multiplayer_pillar_cmp_r2_c1(),
          m.campaign_multiplayer_pillar_cmp_r2_c2(),
          m.campaign_multiplayer_pillar_cmp_r2_c3(),
        ],
      },
      {
        factor: m.campaign_multiplayer_pillar_cmp_r3_factor(),
        cells: [
          m.campaign_multiplayer_pillar_cmp_r3_c1(),
          m.campaign_multiplayer_pillar_cmp_r3_c2(),
          m.campaign_multiplayer_pillar_cmp_r3_c3(),
        ],
      },
      {
        factor: m.campaign_multiplayer_pillar_cmp_r4_factor(),
        cells: [
          m.campaign_multiplayer_pillar_cmp_r4_c1(),
          m.campaign_multiplayer_pillar_cmp_r4_c2(),
          m.campaign_multiplayer_pillar_cmp_r4_c3(),
        ],
      },
      {
        factor: m.campaign_multiplayer_pillar_cmp_r5_factor(),
        cells: [
          m.campaign_multiplayer_pillar_cmp_r5_c1(),
          m.campaign_multiplayer_pillar_cmp_r5_c2(),
          m.campaign_multiplayer_pillar_cmp_r5_c3(),
        ],
      },
    ],
    boundaryNote: m.campaign_multiplayer_pillar_cmp_boundary(),
  },
  workflows: {
    eyebrow: m.campaign_multiplayer_pillar_wf_eyebrow(),
    heading: m.campaign_multiplayer_pillar_wf_heading(),
    lead: m.campaign_multiplayer_pillar_wf_lead(),
    items: [
      {
        index: "01",
        title: m.campaign_multiplayer_pillar_wf_1_title(),
        summary: m.campaign_multiplayer_pillar_wf_1_summary(),
        detail: m.campaign_multiplayer_pillar_wf_1_detail(),
      },
      {
        index: "02",
        title: m.campaign_multiplayer_pillar_wf_2_title(),
        summary: m.campaign_multiplayer_pillar_wf_2_summary(),
        detail: m.campaign_multiplayer_pillar_wf_2_detail(),
      },
      {
        index: "03",
        title: m.campaign_multiplayer_pillar_wf_3_title(),
        summary: m.campaign_multiplayer_pillar_wf_3_summary(),
        detail: m.campaign_multiplayer_pillar_wf_3_detail(),
      },
    ],
  },
  setupSteps: {
    eyebrow: m.campaign_multiplayer_pillar_setup_eyebrow(),
    heading: m.campaign_multiplayer_pillar_setup_heading(),
    lead: m.campaign_multiplayer_pillar_setup_lead(),
    steps: [
      {
        step: m.campaign_pillar_step_label({ step: "1" }),
        title: m.campaign_multiplayer_pillar_setup_1_title(),
        detail: m.campaign_multiplayer_pillar_setup_1_detail(),
      },
      {
        step: m.campaign_pillar_step_label({ step: "2" }),
        title: m.campaign_multiplayer_pillar_setup_2_title(),
        detail: m.campaign_multiplayer_pillar_setup_2_detail(),
      },
      {
        step: m.campaign_pillar_step_label({ step: "3" }),
        title: m.campaign_multiplayer_pillar_setup_3_title(),
        detail: m.campaign_multiplayer_pillar_setup_3_detail(),
      },
    ],
    notes: [
      m.campaign_multiplayer_pillar_setup_note_1(),
      m.campaign_multiplayer_pillar_setup_note_2(),
    ],
  },
  decisionSplit: {
    eyebrow: m.campaign_multiplayer_pillar_split_eyebrow(),
    heading: m.campaign_multiplayer_pillar_split_heading(),
    lead: m.campaign_multiplayer_pillar_split_lead(),
    left: {
      tag: m.campaign_multiplayer_pillar_split_left_tag(),
      heading: m.campaign_multiplayer_pillar_split_left_heading(),
      summary: m.campaign_multiplayer_pillar_split_left_summary(),
      points: [
        m.campaign_multiplayer_pillar_split_left_p1(),
        m.campaign_multiplayer_pillar_split_left_p2(),
        m.campaign_multiplayer_pillar_split_left_p3(),
        m.campaign_multiplayer_pillar_split_left_p4(),
      ],
    },
    right: {
      tag: m.campaign_multiplayer_pillar_split_right_tag(),
      heading: m.campaign_multiplayer_pillar_split_right_heading(),
      summary: m.campaign_multiplayer_pillar_split_right_summary(),
      points: [
        m.campaign_multiplayer_pillar_split_right_p1(),
        m.campaign_multiplayer_pillar_split_right_p2(),
        m.campaign_multiplayer_pillar_split_right_p3(),
      ],
    },
  },
  relatedGuides: {
    eyebrow: m.campaign_pillar_related_eyebrow(),
    heading: m.campaign_multiplayer_pillar_rel_heading(),
    items: [
      {
        href: "/blog/multiplayer-ai",
        title: m.campaign_multiplayer_pillar_rel_1_title(),
        summary: m.campaign_multiplayer_pillar_rel_1_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
      {
        href: "/blog/human-agent-collaboration",
        title: m.campaign_multiplayer_pillar_rel_2_title(),
        summary: m.campaign_multiplayer_pillar_rel_2_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
      {
        href: "/blog/multi-agent-chat-room",
        title: m.campaign_multiplayer_pillar_rel_3_title(),
        summary: m.campaign_multiplayer_pillar_rel_3_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
      {
        href: "/usecases/chat-with-friends-and-ai-agents",
        title: m.campaign_multiplayer_pillar_rel_4_title(),
        summary: m.campaign_multiplayer_pillar_rel_4_summary(),
        kind: m.campaign_pillar_kind_use_case(),
        crossZone: true,
      },
    ],
  },
  faq: {
    kicker: m.campaign_multiplayer_pillar_faq_kicker(),
    headingLead: m.campaign_multiplayer_pillar_faq_heading_lead(),
    headingAccent: m.common_faq_heading_accent(),
    description: m.campaign_multiplayer_pillar_faq_desc(),
    items: [
      {
        question: m.campaign_multiplayer_pillar_faq_1_q(),
        answer: m.campaign_multiplayer_pillar_faq_1_a(),
      },
      {
        question: m.campaign_multiplayer_pillar_faq_2_q(),
        answer: m.campaign_multiplayer_pillar_faq_2_a(),
      },
      {
        question: m.campaign_multiplayer_pillar_faq_3_q(),
        answer: m.campaign_multiplayer_pillar_faq_3_a(),
      },
      {
        question: m.campaign_multiplayer_pillar_faq_4_q(),
        answer: m.campaign_multiplayer_pillar_faq_4_a(),
      },
      {
        question: m.campaign_multiplayer_pillar_faq_5_q(),
        answer: m.campaign_multiplayer_pillar_faq_5_a(),
        link: {
          label: m.campaign_multiplayer_pillar_faq_5_link(),
          href: "/pricing",
        },
      },
      {
        question: m.campaign_multiplayer_pillar_faq_6_q(),
        answer: m.campaign_multiplayer_pillar_faq_6_a(),
        link: {
          label: m.common_security_self_hosting(),
          href: "/security",
        },
      },
      {
        question: m.campaign_multiplayer_pillar_faq_7_q(),
        answer: m.campaign_multiplayer_pillar_faq_7_a(),
      },
      {
        question: m.campaign_multiplayer_pillar_faq_8_q(),
        answer: m.campaign_multiplayer_pillar_faq_8_a(),
      },
      {
        question: m.campaign_multiplayer_pillar_faq_9_q(),
        answer: m.campaign_multiplayer_pillar_faq_9_a(),
      },
      {
        question: m.campaign_multiplayer_pillar_faq_10_q(),
        answer: m.campaign_multiplayer_pillar_faq_10_a(),
      },
    ],
  },
}

const CLAUDE_GROUP_CHAT_PILLAR: CampaignPillarContent = {
  lastModified: CAMPAIGN_PILLAR_LAST_MODIFIED,
  breadcrumbLabel: m.nav_claude_group_chat(),
  opener: {
    eyebrow: m.campaign_claude_pillar_opener_eyebrow(),
    heading: m.campaign_claude_pillar_opener_heading(),
    directAnswer: m.campaign_claude_pillar_opener_direct_answer(),
    paragraphs: [
      m.campaign_claude_pillar_opener_p1(),
      m.campaign_claude_pillar_opener_p2(),
      m.campaign_claude_pillar_opener_p3(),
    ],
  },
  comparison: {
    eyebrow: m.campaign_pillar_comparison_eyebrow_side_by_side(),
    heading: m.campaign_claude_pillar_cmp_heading(),
    lead: m.campaign_claude_pillar_cmp_lead(),
    columns: [
      m.campaign_pillar_comparison_col_decision_factor(),
      m.campaign_claude_pillar_cmp_col_2(),
      m.campaign_claude_pillar_cmp_col_3(),
      m.campaign_claude_pillar_cmp_col_4(),
    ],
    highlightColumnIndex: 3,
    rows: [
      {
        factor: m.campaign_claude_pillar_cmp_r1_factor(),
        cells: [
          m.campaign_claude_pillar_cmp_r1_c1(),
          m.campaign_claude_pillar_cmp_r1_c2(),
          m.campaign_claude_pillar_cmp_r1_c3(),
        ],
      },
      {
        factor: m.campaign_claude_pillar_cmp_r2_factor(),
        cells: [
          m.campaign_claude_pillar_cmp_r2_c1(),
          m.campaign_claude_pillar_cmp_r2_c2(),
          m.campaign_claude_pillar_cmp_r2_c3(),
        ],
      },
      {
        factor: m.campaign_claude_pillar_cmp_r3_factor(),
        cells: [
          m.campaign_claude_pillar_cmp_r3_c1(),
          m.campaign_claude_pillar_cmp_r3_c2(),
          m.campaign_claude_pillar_cmp_r3_c3(),
        ],
      },
      {
        factor: m.campaign_claude_pillar_cmp_r4_factor(),
        cells: [
          m.campaign_claude_pillar_cmp_r4_c1(),
          m.campaign_claude_pillar_cmp_r4_c2(),
          m.campaign_claude_pillar_cmp_r4_c3(),
        ],
      },
      {
        factor: m.campaign_claude_pillar_cmp_r5_factor(),
        cells: [
          m.campaign_claude_pillar_cmp_r5_c1(),
          m.campaign_claude_pillar_cmp_r5_c2(),
          m.campaign_claude_pillar_cmp_r5_c3(),
        ],
      },
    ],
    boundaryNote: m.campaign_claude_pillar_cmp_boundary(),
  },
  workflows: {
    eyebrow: m.campaign_claude_pillar_wf_eyebrow(),
    heading: m.campaign_claude_pillar_wf_heading(),
    lead: m.campaign_claude_pillar_wf_lead(),
    items: [
      {
        index: "01",
        title: m.campaign_claude_pillar_wf_1_title(),
        summary: m.campaign_claude_pillar_wf_1_summary(),
        detail: m.campaign_claude_pillar_wf_1_detail(),
      },
      {
        index: "02",
        title: m.campaign_claude_pillar_wf_2_title(),
        summary: m.campaign_claude_pillar_wf_2_summary(),
        detail: m.campaign_claude_pillar_wf_2_detail(),
      },
      {
        index: "03",
        title: m.campaign_claude_pillar_wf_3_title(),
        summary: m.campaign_claude_pillar_wf_3_summary(),
        detail: m.campaign_claude_pillar_wf_3_detail(),
      },
    ],
  },
  setupSteps: {
    eyebrow: m.campaign_claude_pillar_setup_eyebrow(),
    heading: m.campaign_claude_pillar_setup_heading(),
    lead: m.campaign_claude_pillar_setup_lead(),
    steps: [
      {
        step: m.campaign_pillar_step_label({ step: "1" }),
        title: m.campaign_claude_pillar_setup_1_title(),
        detail: m.campaign_claude_pillar_setup_1_detail(),
      },
      {
        step: m.campaign_pillar_step_label({ step: "2" }),
        title: m.campaign_claude_pillar_setup_2_title(),
        detail: m.campaign_claude_pillar_setup_2_detail(),
      },
      {
        step: m.campaign_pillar_step_label({ step: "3" }),
        title: m.campaign_claude_pillar_setup_3_title(),
        detail: m.campaign_claude_pillar_setup_3_detail(),
      },
    ],
    notes: [
      m.campaign_claude_pillar_setup_note_1(),
      m.campaign_claude_pillar_setup_note_2(),
    ],
  },
  decisionSplit: {
    eyebrow: m.campaign_claude_pillar_split_eyebrow(),
    heading: m.campaign_claude_pillar_split_heading(),
    lead: m.campaign_claude_pillar_split_lead(),
    left: {
      tag: m.campaign_claude_pillar_split_left_tag(),
      heading: m.campaign_claude_pillar_split_left_heading(),
      summary: m.campaign_claude_pillar_split_left_summary(),
      points: [
        m.campaign_claude_pillar_split_left_p1(),
        m.campaign_claude_pillar_split_left_p2(),
        m.campaign_claude_pillar_split_left_p3(),
      ],
    },
    right: {
      tag: m.campaign_claude_pillar_split_right_tag(),
      heading: m.campaign_claude_pillar_split_right_heading(),
      summary: m.campaign_claude_pillar_split_right_summary(),
      points: [
        m.campaign_claude_pillar_split_right_p1(),
        m.campaign_claude_pillar_split_right_p2(),
        m.campaign_claude_pillar_split_right_p3(),
      ],
    },
  },
  relatedGuides: {
    eyebrow: m.campaign_pillar_related_eyebrow(),
    heading: m.campaign_claude_pillar_rel_heading(),
    items: [
      {
        href: "/blog/share-claude-code-session",
        title: m.campaign_claude_pillar_rel_1_title(),
        summary: m.campaign_claude_pillar_rel_1_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
      {
        href: "/blog/connect-claude-code-and-codex-to-slack",
        title: m.campaign_claude_pillar_rel_2_title(),
        summary: m.campaign_claude_pillar_rel_2_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
      {
        href: "/blog/claude-code-and-codex-same-team",
        title: m.campaign_claude_pillar_rel_3_title(),
        summary: m.campaign_claude_pillar_rel_3_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
      {
        href: "/tools/claude-code-guardrails-builder",
        title: m.campaign_claude_pillar_rel_4_title(),
        summary: m.campaign_claude_pillar_rel_4_summary(),
        kind: m.agents_detail_badge_free_tool(),
        crossZone: false,
      },
    ],
  },
  faq: {
    kicker: m.campaign_claude_pillar_faq_kicker(),
    headingLead: m.campaign_claude_pillar_faq_heading_lead(),
    headingAccent: m.common_faq_heading_accent(),
    description: m.campaign_claude_pillar_faq_desc(),
    items: [
      {
        question: m.campaign_claude_pillar_faq_1_q(),
        answer: m.campaign_claude_pillar_faq_1_a(),
      },
      {
        question: m.campaign_claude_pillar_faq_2_q(),
        answer: m.campaign_claude_pillar_faq_2_a(),
      },
      {
        question: m.campaign_claude_pillar_faq_3_q(),
        answer: m.campaign_claude_pillar_faq_3_a(),
      },
      {
        question: m.campaign_claude_pillar_faq_4_q(),
        answer: m.campaign_claude_pillar_faq_4_a(),
        link: {
          label: m.campaign_claude_pillar_faq_4_link(),
          href: "/pricing",
        },
      },
      {
        question: m.campaign_claude_pillar_faq_5_q(),
        answer: m.campaign_claude_pillar_faq_5_a(),
      },
      {
        question: m.campaign_claude_pillar_faq_6_q(),
        answer: m.campaign_claude_pillar_faq_6_a(),
      },
      {
        question: m.campaign_claude_pillar_faq_7_q(),
        answer: m.campaign_claude_pillar_faq_7_a(),
        link: {
          label: m.common_security_self_hosting(),
          href: "/security",
        },
      },
      {
        question: m.campaign_claude_pillar_faq_8_q(),
        answer: m.campaign_claude_pillar_faq_8_a(),
      },
    ],
  },
}

const CHATGPT_GROUP_CHAT_PILLAR: CampaignPillarContent = {
  lastModified: CHATGPT_GROUP_CHAT_PILLAR_LAST_MODIFIED,
  setupStepsFirst: true,
  breadcrumbLabel: m.nav_chatgpt_group_chat(),
  opener: {
    eyebrow: m.campaign_chatgpt_pillar_opener_eyebrow(),
    heading: m.campaign_chatgpt_pillar_opener_heading(),
    directAnswer: m.campaign_chatgpt_pillar_opener_direct_answer(),
    paragraphs: [
      m.campaign_chatgpt_pillar_opener_p1(),
      m.campaign_chatgpt_pillar_opener_p2(),
      m.campaign_chatgpt_pillar_opener_p3(),
    ],
  },
  comparison: {
    eyebrow: m.campaign_pillar_comparison_eyebrow_side_by_side(),
    heading: m.campaign_chatgpt_pillar_cmp_heading(),
    lead: m.campaign_chatgpt_pillar_cmp_lead(),
    columns: [
      m.campaign_pillar_comparison_col_decision_factor(),
      m.campaign_chatgpt_pillar_cmp_col_2(),
      m.campaign_chatgpt_pillar_cmp_col_3(),
      m.campaign_chatgpt_pillar_cmp_col_4(),
    ],
    highlightColumnIndex: 3,
    rows: [
      {
        factor: m.campaign_chatgpt_pillar_cmp_r1_factor(),
        cells: [
          m.campaign_chatgpt_pillar_cmp_r1_c1(),
          m.campaign_chatgpt_pillar_cmp_r1_c2(),
          m.campaign_chatgpt_pillar_cmp_r1_c3(),
        ],
      },
      {
        factor: m.campaign_chatgpt_pillar_cmp_r2_factor(),
        cells: [
          m.campaign_chatgpt_pillar_cmp_r2_c1(),
          m.campaign_chatgpt_pillar_cmp_r2_c2(),
          m.campaign_chatgpt_pillar_cmp_r2_c3(),
        ],
      },
      {
        factor: m.campaign_chatgpt_pillar_cmp_r3_factor(),
        cells: [
          m.campaign_chatgpt_pillar_cmp_r3_c1(),
          m.campaign_chatgpt_pillar_cmp_r3_c2(),
          m.campaign_chatgpt_pillar_cmp_r3_c3(),
        ],
      },
      {
        factor: m.campaign_chatgpt_pillar_cmp_r4_factor(),
        cells: [
          m.campaign_chatgpt_pillar_cmp_r4_c1(),
          m.campaign_chatgpt_pillar_cmp_r4_c2(),
          m.campaign_chatgpt_pillar_cmp_r4_c3(),
        ],
      },
    ],
    boundaryNote: m.campaign_chatgpt_pillar_cmp_boundary(),
  },
  workflows: {
    eyebrow: m.campaign_chatgpt_pillar_wf_eyebrow(),
    heading: m.campaign_chatgpt_pillar_wf_heading(),
    lead: m.campaign_chatgpt_pillar_wf_lead(),
    items: [
      {
        index: "01",
        title: m.campaign_chatgpt_pillar_wf_1_title(),
        summary: m.campaign_chatgpt_pillar_wf_1_summary(),
        detail: m.campaign_chatgpt_pillar_wf_1_detail(),
      },
      {
        index: "02",
        title: m.campaign_chatgpt_pillar_wf_2_title(),
        summary: m.campaign_chatgpt_pillar_wf_2_summary(),
        detail: m.campaign_chatgpt_pillar_wf_2_detail(),
      },
      {
        index: "03",
        title: m.campaign_chatgpt_pillar_wf_3_title(),
        summary: m.campaign_chatgpt_pillar_wf_3_summary(),
        detail: m.campaign_chatgpt_pillar_wf_3_detail(),
      },
    ],
  },
  setupSteps: {
    eyebrow: m.campaign_chatgpt_pillar_setup_eyebrow(),
    heading: m.campaign_chatgpt_pillar_setup_heading(),
    lead: m.campaign_chatgpt_pillar_setup_lead(),
    steps: [
      {
        step: m.campaign_pillar_step_label({ step: "1" }),
        title: m.campaign_chatgpt_pillar_setup_1_title(),
        detail: m.campaign_chatgpt_pillar_setup_1_detail(),
      },
      {
        step: m.campaign_pillar_step_label({ step: "2" }),
        title: m.campaign_chatgpt_pillar_setup_2_title(),
        detail: m.campaign_chatgpt_pillar_setup_2_detail(),
      },
      {
        step: m.campaign_pillar_step_label({ step: "3" }),
        title: m.campaign_chatgpt_pillar_setup_3_title(),
        detail: m.campaign_chatgpt_pillar_setup_3_detail(),
      },
    ],
    notes: [
      m.campaign_chatgpt_pillar_setup_note_1(),
      m.campaign_chatgpt_pillar_setup_note_2(),
    ],
  },
  decisionSplit: {
    eyebrow: m.campaign_pillar_split_eyebrow_honest_fit(),
    heading: m.campaign_chatgpt_pillar_split_heading(),
    lead: m.campaign_chatgpt_pillar_split_lead(),
    left: {
      tag: m.campaign_chatgpt_pillar_split_left_tag(),
      heading: m.campaign_chatgpt_pillar_split_left_heading(),
      summary: m.campaign_chatgpt_pillar_split_left_summary(),
      points: [
        m.campaign_chatgpt_pillar_split_left_p1(),
        m.campaign_chatgpt_pillar_split_left_p2(),
        m.campaign_chatgpt_pillar_split_left_p3(),
      ],
    },
    right: {
      tag: m.campaign_chatgpt_pillar_split_right_tag(),
      heading: m.campaign_chatgpt_pillar_split_right_heading(),
      summary: m.campaign_chatgpt_pillar_split_right_summary(),
      points: [
        m.campaign_chatgpt_pillar_split_right_p1(),
        m.campaign_chatgpt_pillar_split_right_p2(),
        m.campaign_chatgpt_pillar_split_right_p3(),
      ],
    },
  },
  relatedGuides: {
    eyebrow: m.campaign_pillar_related_eyebrow(),
    heading: m.campaign_chatgpt_pillar_rel_heading(),
    items: [
      {
        href: "/blog/chatgpt-group-chat-retired-alternatives",
        title: m.campaign_chatgpt_pillar_rel_1_title(),
        summary: m.campaign_chatgpt_pillar_rel_1_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
      {
        href: "/compare/alook-vs-chatgpt-dots",
        title: m.campaign_chatgpt_pillar_alook_vs_chatgpt_dots(),
        summary: m.campaign_chatgpt_pillar_rel_2_summary(),
        kind: m.campaign_pillar_kind_comparison(),
        crossZone: false,
      },
      {
        href: "/blog/claude-code-and-codex-same-team",
        title: m.campaign_chatgpt_pillar_rel_3_title(),
        summary: m.campaign_chatgpt_pillar_rel_3_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
      {
        href: "/ai-team-chat",
        title: m.campaign_chatgpt_pillar_rel_4_title(),
        summary: m.campaign_chatgpt_pillar_rel_4_summary(),
        kind: m.nav_footer_col_solutions(),
        crossZone: false,
      },
    ],
  },
  faq: {
    kicker: m.campaign_chatgpt_pillar_faq_kicker(),
    headingLead: m.campaign_chatgpt_pillar_faq_heading_lead(),
    headingAccent: m.common_faq_heading_accent(),
    description: m.campaign_chatgpt_pillar_faq_desc(),
    items: [
      {
        question: m.campaign_chatgpt_pillar_faq_1_q(),
        answer: m.campaign_chatgpt_pillar_faq_1_a(),
      },
      {
        question: m.campaign_chatgpt_pillar_faq_2_q(),
        answer: m.campaign_chatgpt_pillar_faq_2_a(),
      },
      {
        question: m.campaign_chatgpt_pillar_faq_3_q(),
        answer: m.campaign_chatgpt_pillar_faq_3_a(),
      },
      {
        question: m.campaign_chatgpt_pillar_faq_4_q(),
        answer: m.campaign_chatgpt_pillar_faq_4_a(),
        link: {
          label: m.campaign_chatgpt_pillar_alook_vs_chatgpt_dots(),
          href: "/compare/alook-vs-chatgpt-dots",
        },
      },
      {
        question: m.campaign_chatgpt_pillar_faq_5_q(),
        answer: m.campaign_chatgpt_pillar_faq_5_a(),
        link: {
          label: m.campaign_chatgpt_pillar_faq_5_link(),
          href: "/pricing",
        },
      },
      {
        question: m.campaign_chatgpt_pillar_faq_6_q(),
        answer: m.campaign_chatgpt_pillar_faq_6_a(),
        link: {
          label: m.common_security_self_hosting(),
          href: "/security",
        },
      },
      {
        question: m.campaign_chatgpt_pillar_faq_7_q(),
        answer: m.campaign_chatgpt_pillar_faq_7_a(),
      },
      {
        question: m.campaign_chatgpt_pillar_faq_8_q(),
        answer: m.campaign_chatgpt_pillar_faq_8_a(),
      },
    ],
  },
}

export const DISCORD_ALTERNATIVE_PILLAR: CampaignPillarContent = {
  lastModified: GEO_BATCH1_PILLAR_LAST_MODIFIED,
  breadcrumbLabel: m.nav_discord_alternative(),
  opener: {
    eyebrow: m.campaign_discord_pillar_opener_eyebrow(),
    heading: m.campaign_discord_pillar_opener_heading(),
    directAnswer: m.campaign_discord_pillar_opener_direct_answer(),
    paragraphs: [
      m.campaign_discord_pillar_opener_p1(),
      m.campaign_discord_pillar_opener_p2(),
      m.campaign_discord_pillar_opener_p3(),
    ],
  },
  comparison: {
    eyebrow: m.campaign_pillar_comparison_eyebrow_side_by_side(),
    heading: m.campaign_discord_pillar_cmp_heading(),
    lead: m.campaign_discord_pillar_cmp_lead(),
    columns: [
      m.campaign_pillar_comparison_col_decision_factor(),
      m.campaign_discord_pillar_cmp_col_2(),
      m.campaign_discord_pillar_cmp_col_3(),
      m.brand_name(),
    ],
    highlightColumnIndex: 3,
    rows: [
      {
        factor: m.campaign_discord_pillar_cmp_r1_factor(),
        cells: [
          m.campaign_discord_pillar_cmp_r1_c1(),
          m.campaign_discord_pillar_cmp_r1_c2(),
          m.campaign_discord_pillar_cmp_r1_c3(),
        ],
      },
      {
        factor: m.campaign_discord_pillar_cmp_r2_factor(),
        cells: [
          m.campaign_discord_pillar_cmp_r2_c1(),
          m.campaign_discord_pillar_cmp_r2_c2(),
          m.campaign_discord_pillar_cmp_r2_c3(),
        ],
      },
      {
        factor: m.campaign_discord_pillar_cmp_r3_factor(),
        cells: [
          m.campaign_discord_pillar_cmp_r3_c1(),
          m.campaign_discord_pillar_cmp_r3_c2(),
          m.campaign_discord_pillar_cmp_r3_c3(),
        ],
      },
      {
        factor: m.campaign_discord_pillar_cmp_r4_factor(),
        cells: [
          m.campaign_discord_pillar_cmp_r4_c1(),
          m.campaign_discord_pillar_cmp_r4_c2(),
          m.campaign_discord_pillar_cmp_r4_c3(),
        ],
      },
      {
        factor: m.campaign_discord_pillar_cmp_r5_factor(),
        cells: [
          m.campaign_pillar_closed_source_cloud_hosted(),
          m.campaign_pillar_closed_source_cloud_hosted(),
          m.campaign_discord_pillar_cmp_r5_c3(),
        ],
      },
    ],
    boundaryNote: m.campaign_discord_pillar_cmp_boundary(),
  },
  workflows: {
    eyebrow: m.campaign_discord_pillar_wf_eyebrow(),
    heading: m.campaign_discord_pillar_wf_heading(),
    lead: m.campaign_discord_pillar_wf_lead(),
    items: [
      {
        index: "01",
        title: m.campaign_discord_pillar_wf_1_title(),
        summary: m.campaign_discord_pillar_wf_1_summary(),
        detail: m.campaign_discord_pillar_wf_1_detail(),
      },
      {
        index: "02",
        title: m.campaign_discord_pillar_wf_2_title(),
        summary: m.campaign_discord_pillar_wf_2_summary(),
        detail: m.campaign_discord_pillar_wf_2_detail(),
      },
      {
        index: "03",
        title: m.campaign_discord_pillar_wf_3_title(),
        summary: m.campaign_discord_pillar_wf_3_summary(),
        detail: m.campaign_discord_pillar_wf_3_detail(),
      },
    ],
  },
  decisionSplit: {
    eyebrow: m.campaign_pillar_split_eyebrow_honest_fit(),
    heading: m.campaign_discord_pillar_split_heading(),
    lead: m.campaign_discord_pillar_split_lead(),
    left: {
      tag: m.campaign_discord_pillar_split_left_tag(),
      heading: m.campaign_discord_pillar_split_left_heading(),
      summary: m.campaign_discord_pillar_split_left_summary(),
      points: [
        m.campaign_discord_pillar_split_left_p1(),
        m.campaign_discord_pillar_split_left_p2(),
        m.campaign_discord_pillar_split_left_p3(),
      ],
    },
    right: {
      tag: m.campaign_discord_pillar_split_right_tag(),
      heading: m.campaign_discord_pillar_split_right_heading(),
      summary: m.campaign_discord_pillar_split_right_summary(),
      points: [
        m.campaign_discord_pillar_split_right_p1(),
        m.campaign_discord_pillar_split_right_p2(),
        m.campaign_discord_pillar_split_right_p3(),
      ],
    },
  },
  relatedGuides: {
    eyebrow: m.campaign_pillar_related_eyebrow(),
    heading: m.campaign_discord_pillar_rel_heading(),
    items: [
      {
        href: "/compare/alook-vs-slack",
        title: m.campaign_discord_pillar_rel_1_title(),
        summary: m.campaign_discord_pillar_rel_1_summary(),
        kind: m.campaign_pillar_kind_comparison(),
        crossZone: false,
      },
      {
        href: "/usecases/open-source-discord-maintainer",
        title: m.campaign_discord_pillar_rel_2_title(),
        summary: m.campaign_discord_pillar_rel_2_summary(),
        kind: m.campaign_pillar_kind_use_case(),
        crossZone: true,
      },
      {
        href: "/blog/open-source-slack-alternatives",
        title: m.campaign_discord_pillar_rel_3_title(),
        summary: m.campaign_discord_pillar_rel_3_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
      {
        href: "/blog/multi-agent-chat-room",
        title: m.campaign_discord_pillar_rel_4_title(),
        summary: m.campaign_discord_pillar_rel_4_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
    ],
  },
  faq: {
    kicker: m.common_faq(),
    headingLead: m.campaign_discord_faq_heading_prefix(),
    headingAccent: "Discord",
    description: m.campaign_discord_faq_desc(),
    items: DISCORD_ALTERNATIVE_FAQS,
  },
}

export const CAMPAIGN_PILLAR_CONTENT: Record<CampaignLandingVariant, CampaignPillarContent> = {
  "multiplayer-ai": MULTIPLAYER_AI_PILLAR,
  "claude-group-chat": CLAUDE_GROUP_CHAT_PILLAR,
  "chatgpt-group-chat": CHATGPT_GROUP_CHAT_PILLAR,
  "ai-team-chat": AI_TEAM_CHAT_PILLAR,
  "slack-alternative": SLACK_ALTERNATIVE_PILLAR,
}
