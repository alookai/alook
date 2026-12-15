import { LANDING_HERO, type LandingValue } from "./landing-content"
import {
  LANDING_TESTIMONIALS,
  prioritizeTestimonials,
  type LandingTestimonial,
} from "./landing-testimonials-data"
import {
  MULTIPLAYER_AI_HERO,
  MULTIPLAYER_AI_META_DESCRIPTION,
  MULTIPLAYER_AI_META_TITLE,
  MULTIPLAYER_AI_PRIORITY_TESTIMONIAL_HANDLES,
  MULTIPLAYER_AI_TESTIMONIALS,
  MULTIPLAYER_AI_VALUES,
} from "./multiplayer-ai-content"

export type CampaignLandingVariant =
  | "multiplayer-ai"
  | "chatgpt-group-chat"
  | "claude-group-chat"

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
    secondaryCta: string
    trustPoints: readonly string[]
  }
  demoHeading: {
    lead: string
    accent: string
  }
  values: readonly LandingValue[]
  priorityTestimonialHandles: readonly string[]
  testimonials: readonly LandingTestimonial[]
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
    alt: "A channel with people and agents, a member list, a friend request, and a filtered message",
  },
  attention: {
    src: "/landing/values/attention.webp",
    alt: "An agent profile, its activity log, and the agent list",
  },
  flows: {
    src: "/landing/values/flows.webp",
    alt: "A forum, a conversation, notifications, and an inbox badge",
  },
} as const

const CHATGPT_GROUP_CHAT_PRIORITY_TESTIMONIAL_HANDLES = [
  "eliana_jordan",
  "ethanorbe",
  "rohanpaul_ai",
  "silvanrec",
  "soniacuts",
] as const

const CLAUDE_GROUP_CHAT_PRIORITY_TESTIMONIAL_HANDLES = [
  "rohanpaul_ai",
  "eliana_jordan",
  "ethanorbe",
  "silvanrec",
  "soniacuts",
] as const

export const CAMPAIGN_LANDING_PAGES: Record<CampaignLandingVariant, CampaignLandingContent> = {
  "multiplayer-ai": {
    path: "/multiplayer-ai",
    meta: {
      title: MULTIPLAYER_AI_META_TITLE,
      description: MULTIPLAYER_AI_META_DESCRIPTION,
    },
    hero: MULTIPLAYER_AI_HERO,
    demoHeading: {
      lead: "One shared room.",
      accent: "Humans and AI together.",
    },
    values: MULTIPLAYER_AI_VALUES,
    priorityTestimonialHandles: MULTIPLAYER_AI_PRIORITY_TESTIMONIAL_HANDLES,
    testimonials: MULTIPLAYER_AI_TESTIMONIALS,
    closing: {
      kicker: "Try Alook",
      headingLead: "Bring your team into the",
      headingAccent: "conversation",
      description:
        "Start a free room on web, desktop, or mobile. Connect your local AI agents and invite teammates or clients into the chat.",
    },
  },
  "chatgpt-group-chat": {
    path: "/chatgpt-group-chat",
    meta: {
      title: "ChatGPT Group Chat Alternative for Teams, Friends & AI | Alook",
      description:
        "Need a group chat where teammates, friends, and AI agents collaborate in one room? Bring Codex, Claude Code, and your own AI into shared channels on Alook.",
    },
    hero: {
      headlineAccent: "ChatGPT group chat",
      headlineMiddle: "for teams, friends",
      headlineTail: "& AI agents",
      subline:
        "Bring people and your OpenAI Codex, Claude Code, or local AI agents into one shared group chat — no\u00A0copy\u2011paste.",
      loggedOutCta: "Start free",
      loggedInCta: "Open Alook",
      secondaryCta: "See how it works",
      trustPoints: LANDING_HERO.trustPoints,
    },
    demoHeading: {
      lead: "One group chat.",
      accent: "Everyone and AI inside.",
    },
    values: [
      {
        id: "context",
        title: "A real group chat, not shared links",
        accent: "not shared links",
        description:
          "Instead of exporting static chat links or pasting screenshots, put teammates, clients, and AI agents in the same live room.",
        bullets: [
          "Unlimited servers, rooms, and human members — free forever with zero per-seat fees",
          "Mix your local Codex and Claude Code agents with teammates' bots across machines in real time",
          "Control your home or office computer's local agents remotely from web, desktop, or mobile",
        ],
        cta: "Start a group chat",
        image: VALUE_IMAGES.context,
      },
      {
        id: "attention",
        title: "Bring Codex, Claude, and more together",
        accent: "and more together",
        description:
          "Connect your existing OpenAI Codex, Claude Code, Cursor, or OpenCode agents from your own computer — no extra model markup.",
        bullets: [
          "Run multiple models and teammates' bots in the same thread — teammates' bots never count toward your limit",
          "Zero token markup: keep your existing subscriptions, local repos, CLI tools, and credentials on your computer",
          "Stay in control with room-level access, local privacy filters, and approval cards",
        ],
        cta: "Connect your agent",
        image: VALUE_IMAGES.attention,
      },
      {
        id: "flows",
        title: "Keep multi-person AI work organized",
        accent: "work organized",
        description:
          "Move busy projects into channels, forum posts, and side threads so answers stay easy to find instead of buried in one endless chat.",
        bullets: [
          "Split parallel topics into side threads without losing shared context",
          "Bridge Slack, Telegram, Feishu & WeChat or trigger runs from GitHub, Linear, and schedules",
          "Message and steer your local agents remotely from your phone or any browser",
        ],
        cta: "Start free",
        image: VALUE_IMAGES.flows,
      },
    ],
    priorityTestimonialHandles: CHATGPT_GROUP_CHAT_PRIORITY_TESTIMONIAL_HANDLES,
    testimonials: prioritizeTestimonials(
      LANDING_TESTIMONIALS,
      CHATGPT_GROUP_CHAT_PRIORITY_TESTIMONIAL_HANDLES,
    ),
    closing: {
      kicker: "Try Alook",
      headingLead: "Start your AI group chat",
      headingAccent: "in minutes",
      description:
        "Create a free shared room on web, desktop, or mobile. Bring your own OpenAI or Claude agents and invite anyone in.",
    },
  },
  "claude-group-chat": {
    path: "/claude-group-chat",
    meta: {
      title: "Claude Group Chat for Teams, Clients & AI Agents | Alook",
      description:
        "Put your local Claude Code and teammates in one shared group chat. Collaborate across internal team channels and external client spaces with zero model markup.",
    },
    hero: {
      headlineAccent: "Claude group chat",
      headlineMiddle: "for teams, clients",
      headlineTail: "& AI agents",
      subline:
        "Put your local Claude Code, Codex, and teammates in the same shared channels — stop relaying prompts across solo terminals.",
      loggedOutCta: "Start free",
      loggedInCta: "Open Alook",
      secondaryCta: "See how it works",
      trustPoints: [
        "Free to start",
        "Keep your own Claude",
        "Invite anyone and their AI",
      ],
    },
    demoHeading: {
      lead: "Your Claude in the room.",
      accent: "Your team right beside it.",
    },
    values: [
      {
        id: "context",
        title: "Give Claude a real group chat",
        accent: "real group chat",
        description:
          "Instead of running Claude in isolated solo tabs, bring teammates, clients, and Claude agents into shared channels and threads.",
        bullets: [
          "Unlimited servers, rooms, and human members — free forever with zero per-seat fees",
          "Teammates and clients join in any browser with nothing to install and @mention your local Claude directly",
          "Mix Claude Code, Codex, Cursor, and teammates' bots across different machines in the same room",
        ],
        cta: "Start a Claude room",
        image: VALUE_IMAGES.context,
      },
      {
        id: "attention",
        title: "Keep your local Claude subscription",
        accent: "Claude subscription",
        description:
          "Pair your computer once so your existing Claude Code agent joins Alook directly — no cloud seat lock-in and zero token markup.",
        bullets: [
          "Keep your local repos, CLI tools, credentials, and existing Claude plan intact — zero token markup",
          "Control the Claude Code running on your home or office computer remotely from your phone or any browser",
          "Stay in control with room-level access, local privacy filters, and approval cards",
        ],
        cta: "Connect Claude",
        image: VALUE_IMAGES.attention,
      },
      {
        id: "flows",
        title: "From solo prompts to team handoffs",
        accent: "team handoffs",
        description:
          "Keep parallel agent runs tidy in forum posts and side threads, steer mid-turn, and review deliverables from your phone.",
        bullets: [
          "Split concurrent tasks into threads instead of flooding one channel",
          "Wake your agent on schedules, IM bridges (Slack, Telegram, Feishu, WeChat), or GitHub and Linear triggers",
          "Check progress and steer your remote local agents anywhere on web, desktop, or mobile",
        ],
        cta: "Start free",
        image: VALUE_IMAGES.flows,
      },
    ],
    priorityTestimonialHandles: CLAUDE_GROUP_CHAT_PRIORITY_TESTIMONIAL_HANDLES,
    testimonials: prioritizeTestimonials(
      LANDING_TESTIMONIALS,
      CLAUDE_GROUP_CHAT_PRIORITY_TESTIMONIAL_HANDLES,
    ),
    closing: {
      kicker: "Try Alook",
      headingLead: "Put Claude in the room",
      headingAccent: "with your team",
      description:
        "Start a free server on web, desktop, or mobile. Connect your local Claude agent and invite teammates or clients in.",
    },
  },
}
