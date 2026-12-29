import * as m from "#paraglide/messages"
import type { CampaignPillarContent } from "./campaign-pillar-content"

const GEO_BATCH1_PRB_LAST_MODIFIED = "2026-12-29"

export const AI_TEAM_CHAT_PILLAR: CampaignPillarContent = {
  lastModified: GEO_BATCH1_PRB_LAST_MODIFIED,
  breadcrumbLabel: m.nav_ai_team_chat(),
  opener: {
    eyebrow: m.campaign_ai_team_chat_pillar_opener_eyebrow(),
    heading: m.campaign_ai_team_chat_pillar_opener_heading(),
    directAnswer: m.campaign_ai_team_chat_pillar_opener_direct_answer(),
    paragraphs: [
      m.campaign_ai_team_chat_pillar_opener_p1(),
      m.campaign_ai_team_chat_pillar_opener_p2(),
      m.campaign_ai_team_chat_pillar_opener_p3(),
    ],
  },
  comparison: {
    eyebrow: m.campaign_pillar_comparison_eyebrow_side_by_side(),
    heading: m.campaign_ai_team_chat_pillar_cmp_heading(),
    lead: m.campaign_ai_team_chat_pillar_cmp_lead(),
    columns: [
      m.campaign_pillar_comparison_col_decision_factor(),
      m.campaign_ai_team_chat_pillar_cmp_col_2(),
      m.campaign_ai_team_chat_pillar_cmp_col_3(),
      m.brand_name(),
    ],
    highlightColumnIndex: 3,
    rows: [
      {
        factor: m.campaign_ai_team_chat_pillar_cmp_r1_factor(),
        cells: [
          m.campaign_ai_team_chat_pillar_cmp_r1_c1(),
          m.campaign_ai_team_chat_pillar_cmp_r1_c2(),
          m.campaign_ai_team_chat_pillar_cmp_r1_c3(),
        ],
      },
      {
        factor: m.campaign_ai_team_chat_pillar_cmp_r2_factor(),
        cells: [
          m.campaign_ai_team_chat_pillar_cmp_r2_c1(),
          m.campaign_ai_team_chat_pillar_cmp_r2_c2(),
          m.campaign_ai_team_chat_pillar_cmp_r2_c3(),
        ],
      },
      {
        factor: m.campaign_ai_team_chat_pillar_cmp_r3_factor(),
        cells: [
          m.campaign_ai_team_chat_pillar_cmp_r3_c1(),
          m.campaign_ai_team_chat_pillar_cmp_r3_c2(),
          m.campaign_ai_team_chat_pillar_cmp_r3_c3(),
        ],
      },
      {
        factor: m.campaign_ai_team_chat_pillar_cmp_r4_factor(),
        cells: [
          m.campaign_ai_team_chat_pillar_cmp_r4_c1(),
          m.campaign_ai_team_chat_pillar_cmp_r4_c2(),
          m.campaign_ai_team_chat_pillar_cmp_r4_c3(),
        ],
      },
      {
        factor: m.campaign_ai_team_chat_pillar_cmp_r5_factor(),
        cells: [
          m.campaign_pillar_closed_source_cloud_hosted(),
          m.campaign_ai_team_chat_pillar_cmp_r5_c2(),
          m.campaign_ai_team_chat_pillar_cmp_r5_c3(),
        ],
      },
    ],
    boundaryNote: m.campaign_ai_team_chat_pillar_cmp_boundary(),
  },
  workflows: {
    eyebrow: m.campaign_ai_team_chat_pillar_wf_eyebrow(),
    heading: m.campaign_ai_team_chat_pillar_wf_heading(),
    lead: m.campaign_ai_team_chat_pillar_wf_lead(),
    items: [
      {
        index: "01",
        title: m.campaign_ai_team_chat_pillar_wf_1_title(),
        summary: m.campaign_ai_team_chat_pillar_wf_1_summary(),
        detail: m.campaign_ai_team_chat_pillar_wf_1_detail(),
      },
      {
        index: "02",
        title: m.campaign_ai_team_chat_pillar_wf_2_title(),
        summary: m.campaign_ai_team_chat_pillar_wf_2_summary(),
        detail: m.campaign_ai_team_chat_pillar_wf_2_detail(),
      },
      {
        index: "03",
        title: m.campaign_ai_team_chat_pillar_wf_3_title(),
        summary: m.campaign_ai_team_chat_pillar_wf_3_summary(),
        detail: m.campaign_ai_team_chat_pillar_wf_3_detail(),
      },
    ],
  },
  setupSteps: {
    eyebrow: m.campaign_ai_team_chat_pillar_setup_eyebrow(),
    heading: m.campaign_ai_team_chat_pillar_setup_heading(),
    lead: m.campaign_ai_team_chat_pillar_setup_lead(),
    steps: [
      {
        step: m.campaign_pillar_step_label({ step: "1" }),
        title: m.campaign_ai_team_chat_pillar_setup_1_title(),
        detail: m.campaign_ai_team_chat_pillar_setup_1_detail(),
      },
      {
        step: m.campaign_pillar_step_label({ step: "2" }),
        title: m.campaign_ai_team_chat_pillar_setup_2_title(),
        detail: m.campaign_ai_team_chat_pillar_setup_2_detail(),
      },
      {
        step: m.campaign_pillar_step_label({ step: "3" }),
        title: m.campaign_ai_team_chat_pillar_setup_3_title(),
        detail: m.campaign_ai_team_chat_pillar_setup_3_detail(),
      },
    ],
    notes: [
      m.campaign_ai_team_chat_pillar_setup_note_1(),
      m.campaign_ai_team_chat_pillar_setup_note_2(),
    ],
  },
  decisionSplit: {
    eyebrow: m.campaign_pillar_split_eyebrow_honest_fit(),
    heading: m.campaign_ai_team_chat_pillar_split_heading(),
    lead: m.campaign_ai_team_chat_pillar_split_lead(),
    left: {
      tag: m.campaign_ai_team_chat_pillar_split_left_tag(),
      heading: m.campaign_ai_team_chat_pillar_split_left_heading(),
      summary: m.campaign_ai_team_chat_pillar_split_left_summary(),
      points: [
        m.campaign_ai_team_chat_pillar_split_left_p1(),
        m.campaign_ai_team_chat_pillar_split_left_p2(),
        m.campaign_ai_team_chat_pillar_split_left_p3(),
        m.campaign_ai_team_chat_pillar_split_left_p4(),
      ],
    },
    right: {
      tag: m.campaign_ai_team_chat_pillar_split_right_tag(),
      heading: m.campaign_ai_team_chat_pillar_split_right_heading(),
      summary: m.campaign_ai_team_chat_pillar_split_right_summary(),
      points: [
        m.campaign_ai_team_chat_pillar_split_right_p1(),
        m.campaign_ai_team_chat_pillar_split_right_p2(),
        m.campaign_ai_team_chat_pillar_split_right_p3(),
      ],
    },
  },
  relatedGuides: {
    eyebrow: m.campaign_pillar_related_eyebrow(),
    heading: m.campaign_ai_team_chat_pillar_rel_heading(),
    items: [
      {
        href: "/blog/ai-team-chat-apps",
        title: m.campaign_ai_team_chat_pillar_rel_1_title(),
        summary: m.campaign_ai_team_chat_pillar_rel_1_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
      {
        href: "/blog/human-agent-collaboration",
        title: m.campaign_ai_team_chat_pillar_rel_2_title(),
        summary: m.campaign_ai_team_chat_pillar_rel_2_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
      {
        href: "/usecases/build-a-startup-with-ai-agents",
        title: m.campaign_ai_team_chat_pillar_rel_3_title(),
        summary: m.campaign_ai_team_chat_pillar_rel_3_summary(),
        kind: m.campaign_pillar_kind_use_case(),
        crossZone: true,
      },
      {
        href: "/tools/ai-agent-cost-calculator",
        title: m.campaign_ai_team_chat_pillar_rel_4_title(),
        summary: m.campaign_ai_team_chat_pillar_rel_4_summary(),
        kind: m.agents_detail_badge_free_tool(),
        crossZone: false,
      },
    ],
  },
  faq: {
    kicker: m.campaign_ai_team_chat_pillar_faq_kicker(),
    headingLead: m.campaign_ai_team_chat_pillar_faq_heading_lead(),
    headingAccent: m.common_faq_heading_accent(),
    description: m.campaign_ai_team_chat_pillar_faq_desc(),
    items: [
      {
        question: m.campaign_ai_team_chat_pillar_faq_1_q(),
        answer: m.campaign_ai_team_chat_pillar_faq_1_a(),
      },
      {
        question: m.campaign_ai_team_chat_pillar_faq_2_q(),
        answer: m.campaign_ai_team_chat_pillar_faq_2_a(),
      },
      {
        question: m.campaign_ai_team_chat_pillar_faq_3_q(),
        answer: m.campaign_ai_team_chat_pillar_faq_3_a(),
        link: {
          label: m.campaign_ai_team_chat_pillar_faq_3_link(),
          href: "/pricing",
        },
      },
      {
        question: m.campaign_ai_team_chat_pillar_faq_4_q(),
        answer: m.campaign_ai_team_chat_pillar_faq_4_a(),
      },
      {
        question: m.campaign_ai_team_chat_pillar_faq_5_q(),
        answer: m.campaign_ai_team_chat_pillar_faq_5_a(),
      },
      {
        question: m.campaign_ai_team_chat_pillar_faq_6_q(),
        answer: m.campaign_ai_team_chat_pillar_faq_6_a(),
        link: {
          label: m.common_security_self_hosting(),
          href: "/security",
        },
      },
      {
        question: m.campaign_ai_team_chat_pillar_faq_7_q(),
        answer: m.campaign_ai_team_chat_pillar_faq_7_a(),
      },
      {
        question: m.campaign_ai_team_chat_pillar_faq_8_q(),
        answer: m.campaign_ai_team_chat_pillar_faq_8_a(),
      },
    ],
  },
}

export const SLACK_ALTERNATIVE_PILLAR: CampaignPillarContent = {
  lastModified: GEO_BATCH1_PRB_LAST_MODIFIED,
  breadcrumbLabel: m.nav_slack_alternative(),
  opener: {
    eyebrow: m.campaign_slack_pillar_opener_eyebrow(),
    heading: m.campaign_slack_pillar_opener_heading(),
    directAnswer: m.campaign_slack_pillar_opener_direct_answer(),
    paragraphs: [
      m.campaign_slack_pillar_opener_p1(),
      m.campaign_slack_pillar_opener_p2(),
      m.campaign_slack_pillar_opener_p3(),
    ],
  },
  comparison: {
    eyebrow: m.campaign_pillar_comparison_eyebrow_side_by_side(),
    heading: m.campaign_slack_pillar_cmp_heading(),
    lead: m.campaign_slack_pillar_cmp_lead(),
    columns: [
      m.campaign_pillar_comparison_col_decision_factor(),
      m.campaign_slack_pillar_cmp_col_2(),
      m.campaign_slack_pillar_cmp_col_3(),
      m.brand_name(),
    ],
    highlightColumnIndex: 3,
    rows: [
      {
        factor: m.campaign_slack_pillar_cmp_r1_factor(),
        cells: [
          m.campaign_slack_pillar_cmp_r1_c1(),
          m.campaign_slack_pillar_cmp_r1_c2(),
          m.campaign_slack_pillar_cmp_r1_c3(),
        ],
      },
      {
        factor: m.campaign_slack_pillar_cmp_r2_factor(),
        cells: [
          m.campaign_slack_pillar_cmp_r2_c1(),
          m.campaign_slack_pillar_cmp_r2_c2(),
          m.campaign_slack_pillar_cmp_r2_c3(),
        ],
      },
      {
        factor: m.campaign_slack_pillar_cmp_r3_factor(),
        cells: [
          m.campaign_slack_pillar_cmp_r3_c1(),
          m.campaign_slack_pillar_cmp_r3_c2(),
          m.campaign_slack_pillar_cmp_r3_c3(),
        ],
      },
      {
        factor: m.campaign_slack_pillar_cmp_r4_factor(),
        cells: [
          m.campaign_slack_pillar_cmp_r4_c1(),
          m.campaign_slack_pillar_cmp_r4_c2(),
          m.campaign_slack_pillar_cmp_r4_c3(),
        ],
      },
      {
        factor: m.campaign_slack_pillar_cmp_r5_factor(),
        cells: [
          m.campaign_slack_pillar_cmp_r5_c1(),
          m.campaign_slack_pillar_cmp_r5_c2(),
          m.campaign_slack_pillar_cmp_r5_c3(),
        ],
      },
    ],
    boundaryNote: m.campaign_slack_pillar_cmp_boundary(),
  },
  workflows: {
    eyebrow: m.campaign_slack_pillar_wf_eyebrow(),
    heading: m.campaign_slack_pillar_wf_heading(),
    lead: m.campaign_slack_pillar_wf_lead(),
    items: [
      {
        index: "01",
        title: m.campaign_slack_pillar_wf_1_title(),
        summary: m.campaign_slack_pillar_wf_1_summary(),
        detail: m.campaign_slack_pillar_wf_1_detail(),
      },
      {
        index: "02",
        title: m.campaign_slack_pillar_wf_2_title(),
        summary: m.campaign_slack_pillar_wf_2_summary(),
        detail: m.campaign_slack_pillar_wf_2_detail(),
      },
      {
        index: "03",
        title: m.campaign_slack_pillar_wf_3_title(),
        summary: m.campaign_slack_pillar_wf_3_summary(),
        detail: m.campaign_slack_pillar_wf_3_detail(),
      },
    ],
  },
  setupSteps: {
    eyebrow: m.campaign_slack_pillar_setup_eyebrow(),
    heading: m.campaign_slack_pillar_setup_heading(),
    lead: m.campaign_slack_pillar_setup_lead(),
    steps: [
      {
        step: m.campaign_pillar_step_label({ step: "1" }),
        title: m.campaign_slack_pillar_setup_1_title(),
        detail: m.campaign_slack_pillar_setup_1_detail(),
      },
      {
        step: m.campaign_pillar_step_label({ step: "2" }),
        title: m.campaign_slack_pillar_setup_2_title(),
        detail: m.campaign_slack_pillar_setup_2_detail(),
      },
      {
        step: m.campaign_pillar_step_label({ step: "3" }),
        title: m.campaign_slack_pillar_setup_3_title(),
        detail: m.campaign_slack_pillar_setup_3_detail(),
      },
    ],
    notes: [
      m.campaign_slack_pillar_setup_note_1(),
      m.campaign_slack_pillar_setup_note_2(),
    ],
  },
  decisionSplit: {
    eyebrow: m.campaign_pillar_split_eyebrow_honest_fit(),
    heading: m.campaign_slack_pillar_split_heading(),
    lead: m.campaign_slack_pillar_split_lead(),
    left: {
      tag: m.campaign_slack_pillar_split_left_tag(),
      heading: m.campaign_slack_pillar_split_left_heading(),
      summary: m.campaign_slack_pillar_split_left_summary(),
      points: [
        m.campaign_slack_pillar_split_left_p1(),
        m.campaign_slack_pillar_split_left_p2(),
        m.campaign_slack_pillar_split_left_p3(),
        m.campaign_slack_pillar_split_left_p4(),
      ],
    },
    right: {
      tag: m.campaign_slack_pillar_split_right_tag(),
      heading: m.campaign_slack_pillar_split_right_heading(),
      summary: m.campaign_slack_pillar_split_right_summary(),
      points: [
        m.campaign_slack_pillar_split_right_p1(),
        m.campaign_slack_pillar_split_right_p2(),
        m.campaign_slack_pillar_split_right_p3(),
      ],
    },
  },
  relatedGuides: {
    eyebrow: m.campaign_pillar_related_eyebrow(),
    heading: m.campaign_slack_pillar_rel_heading(),
    items: [
      {
        href: "/compare/alook-vs-slack",
        title: m.campaign_slack_pillar_rel_1_title(),
        summary: m.campaign_slack_pillar_rel_1_summary(),
        kind: m.campaign_pillar_kind_comparison(),
        crossZone: false,
      },
      {
        href: "/blog/open-source-slack-alternatives",
        title: m.campaign_slack_pillar_rel_2_title(),
        summary: m.campaign_slack_pillar_rel_2_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
      {
        href: "/blog/connect-claude-code-and-codex-to-slack",
        title: m.campaign_slack_pillar_rel_3_title(),
        summary: m.campaign_slack_pillar_rel_3_summary(),
        kind: m.campaign_pillar_kind_blog_guide(),
        crossZone: true,
      },
      {
        href: "/usecases/slack-webhook-local-ai-agent",
        title: m.campaign_slack_pillar_rel_4_title(),
        summary: m.campaign_slack_pillar_rel_4_summary(),
        kind: m.campaign_pillar_kind_use_case(),
        crossZone: true,
      },
    ],
  },
  faq: {
    kicker: m.campaign_slack_pillar_faq_kicker(),
    headingLead: m.campaign_slack_pillar_faq_heading_lead(),
    headingAccent: m.common_faq_heading_accent(),
    description: m.campaign_slack_pillar_faq_desc(),
    items: [
      {
        question: m.campaign_slack_pillar_faq_1_q(),
        answer: m.campaign_slack_pillar_faq_1_a(),
        link: {
          label: m.campaign_slack_pillar_faq_1_link(),
          href: "/pricing",
        },
      },
      {
        question: m.campaign_slack_pillar_faq_2_q(),
        answer: m.campaign_slack_pillar_faq_2_a(),
      },
      {
        question: m.campaign_slack_pillar_faq_3_q(),
        answer: m.campaign_slack_pillar_faq_3_a(),
      },
      {
        question: m.campaign_slack_pillar_faq_4_q(),
        answer: m.campaign_slack_pillar_faq_4_a(),
      },
      {
        question: m.campaign_slack_pillar_faq_5_q(),
        answer: m.campaign_slack_pillar_faq_5_a(),
      },
      {
        question: m.campaign_slack_pillar_faq_6_q(),
        answer: m.campaign_slack_pillar_faq_6_a(),
      },
      {
        question: m.campaign_slack_pillar_faq_7_q(),
        answer: m.campaign_slack_pillar_faq_7_a(),
        link: {
          label: m.common_security_self_hosting(),
          href: "/security",
        },
      },
      {
        question: m.campaign_slack_pillar_faq_8_q(),
        answer: m.campaign_slack_pillar_faq_8_a(),
      },
    ],
  },
}
