import { LANDING_HERO, type LandingValue } from "./landing-content"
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
      accent: "Humans and AI together",
    },
    values: MULTIPLAYER_AI_VALUES,
    closing: {
      kicker: "Try Alook",
      headingLead: "Bring your team into the",
      headingAccent: "conversation",
      description:
        "Start a free room on web, desktop, or mobile. Invite teammates or clients with zero setup, and connect your local AI agents whenever you want.",
    },
  },
  "chatgpt-group-chat": {
    path: "/chatgpt-group-chat",
    meta: {
      title: "ChatGPT Group Chat for Teams, Friends & AI Agents | Alook",
      description:
        "Start a real group chat for teammates, friends, and AI agents. Join free with no setup, connect your local OpenAI Codex or Claude Code, and skip copy-paste.",
    },
    hero: {
      headlineAccent: "ChatGPT group chat",
      headlineMiddle: "for teams, friends",
      headlineTail: "& AI agents",
      subline:
        "Chat free with teammates and friends in shared rooms, and bring local OpenAI Codex or Claude Code inside.",
      loggedOutCta: "Start free",
      loggedInCta: "Open Alook",
      secondaryCta: "See how it works",
      trustPoints: LANDING_HERO.trustPoints,
    },
    demoHeading: {
      lead: "One group chat.",
      accent: "Everyone and AI inside",
    },
    values: [
      {
        id: "context",
        title: "A real group chat, not shared links",
        accent: "not shared links",
        description:
          "Skip static chat snapshots and screenshots. Put friends, teammates, clients, and local AI agents in one live room where anyone joins free.",
        bullets: [
          "Unlimited servers, rooms, and human members at $0 per seat forever",
          "Mix local OpenAI Codex, Claude Code, and teammates' bots in real time",
          "Control your computer's agents remotely from phone or browser",
        ],
        cta: "Start a group chat",
        image: VALUE_IMAGES.context,
      },
      {
        id: "attention",
        title: "Bring Codex, Claude, and more together",
        accent: "and more together",
        description:
          "Connect your existing OpenAI Codex, Claude Code, Cursor, or OpenCode agents from your own computer without paying twice for AI.",
        bullets: [
          "Mix multiple models and teammates' bots, with theirs never counting toward your quota",
          "Zero token markup: keep your own plan, tools, and local files on your machine",
          "Local privacy filters hard-block passwords, API keys, emails, and phone numbers before messages leave your computer",
        ],
        bulletLinks: [
          { label: "Local privacy filters", href: "/security" },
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
          "Split parallel topics into side threads without losing context",
          "Reach your Alook agents from Slack, Telegram, Feishu, or WeChat, plus alerts and schedules",
          "Message your computer's agents from your phone or browser anywhere",
        ],
        cta: "Start free",
        image: VALUE_IMAGES.flows,
      },
    ],
    closing: {
      kicker: "Try Alook",
      headingLead: "Start your AI group chat",
      headingAccent: "in minutes",
      description:
        "Create a free shared room on web, desktop, or mobile. Invite friends or teammates with zero setup and bring your own OpenAI Codex or Claude agents in.",
    },
  },
  "claude-group-chat": {
    path: "/claude-group-chat",
    meta: {
      title: "Claude Group Chat for Teams, Clients & AI Agents | Alook",
      description:
        "Put Claude in a real group chat with teammates and clients. Anyone joins free with no Claude seat needed, while local Claude Code stays on your machine.",
    },
    hero: {
      headlineAccent: "Claude group chat",
      headlineMiddle: "for teams, clients",
      headlineTail: "& AI agents",
      subline:
        "Chat free with teammates and clients in shared rooms, and bring local Claude Code into the thread.",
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
      accent: "Your team right beside it",
    },
    values: [
      {
        id: "context",
        title: "Give Claude a real group chat",
        accent: "real group chat",
        description:
          "Bring teammates, clients, and local Claude Code into shared channels and side threads so everyone collaborates live without relaying prompts.",
        bullets: [
          "Unlimited servers, rooms, and members at $0 per seat forever",
          "Teammates and clients join free in any browser with no Claude account needed",
          "Mix local Claude Code, Codex, and teammates' bots in one room",
        ],
        cta: "Start a Claude room",
        image: VALUE_IMAGES.context,
      },
      {
        id: "attention",
        title: "Keep your local Claude subscription",
        accent: "Claude subscription",
        description:
          "Connect your computer once so your existing Claude Code agent joins Alook directly with no per-seat lock-in and zero model markup.",
        bullets: [
          "Zero extra AI fees: keep your own Claude Pro/Max or API plan, tools, and files local",
          "Control your computer's Claude Code from phone or browser anywhere",
          "Local privacy filters hard-block passwords, API keys, emails, and phone numbers before messages leave your computer",
        ],
        bulletLinks: [
          { label: "Local privacy filters", href: "/security" },
        ],
        cta: "Connect Claude",
        image: VALUE_IMAGES.attention,
      },
      {
        id: "flows",
        title: "From solo prompts to team handoffs",
        accent: "team handoffs",
        description:
          "Keep busy projects tidy in separate threads, jump in anytime, and check updates from your phone.",
        bullets: [
          "Split parallel tasks into threads instead of flooding chat",
          "Reach your Alook agents from Slack, Telegram, Feishu, or WeChat, plus alerts and schedules",
          "Message your computer's Claude Code from web, desktop, or phone",
        ],
        cta: "Start free",
        image: VALUE_IMAGES.flows,
      },
    ],
    closing: {
      kicker: "Try Alook",
      headingLead: "Put Claude in the room",
      headingAccent: "with your team",
      description:
        "Start a free server on web, desktop, or mobile. Invite teammates or clients free and connect your local Claude Code right into the room.",
    },
  },
}
