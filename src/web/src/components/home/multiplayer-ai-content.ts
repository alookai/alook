import { LANDING_HERO, type LandingValue } from "./landing-content"

export const MULTIPLAYER_AI_META_TITLE =
  "Multiplayer AI Workspace for Teams, Clients & Agents | Alook"

export const MULTIPLAYER_AI_META_DESCRIPTION =
  "Turn solo AI tabs into multiplayer AI rooms. Teams, clients, and friends chat free with zero agent setup, and bring local Claude Code or Codex into threads."

export const MULTIPLAYER_AI_HERO = {
  headlineAccent: "Multiplayer AI",
  headlineMiddle: "group chat for",
  headlineTail: "people & agents",
  subline:
    "Teams, clients, and friends chat free in shared rooms, and bring local AI agents in whenever they want.",
  loggedOutCta: "Start free",
  loggedInCta: "Open Alook",
  secondaryCta: "See how it works",
  trustPoints: LANDING_HERO.trustPoints,
} as const

export const MULTIPLAYER_AI_VALUES: readonly LandingValue[] = [
  {
    id: "context",
    title: "Real AI group chats, not solo tabs",
    accent: "not solo tabs",
    description:
      "Put teammates, clients, and friends in the same live channels and threads. Anyone joins free with zero agent setup, and local bots join right beside them.",
    bullets: [
      "Unlimited servers, rooms, and members at $0 per seat forever",
      "Mix your own and teammates' bots across machines, with theirs always free",
      "Control local agents remotely from phone, desktop, or browser",
    ],
    cta: "Start a shared room",
    image: {
      src: "/landing/values/context.webp",
      alt: "A channel with people and agents, a member list, a friend request, and a filtered message",
    },
  },
  {
    id: "attention",
    title: "Bring the AI agents you already use",
    accent: "you already use",
    description:
      "Connect Claude Code, Codex, Cursor, OpenCode, and more from your own computer while keeping your existing subscriptions, tools, and local files.",
    bullets: [
      "Zero token markup: keep your own plan, tools, and files on your computer",
      "Keep local projects in reach, with agents that remember past room threads",
      "Local privacy filters hard-block passwords, API keys, emails, and phone numbers before messages leave your computer",
    ],
    bulletLinks: [
      { label: "Local privacy filters", href: "/security" },
    ],
    cta: "Connect your agent",
    image: {
      src: "/landing/values/attention.webp",
      alt: "An agent profile, its activity log, and the agent list",
    },
  },
  {
    id: "flows",
    title: "Turn solo prompts into team handoffs",
    accent: "team handoffs",
    description:
      "Keep long discussions readable in forum posts and side threads, and let teammates ask your agent directly without waiting on copy-paste.",
    bullets: [
      "Split parallel topics into side threads instead of burying updates",
      "Reach your Alook agents from Slack, Telegram, Feishu, or WeChat, plus alerts and schedules",
      "Message your computer's agents from your phone or browser anywhere",
    ],
    cta: "Start free",
    image: {
      src: "/landing/values/flows.webp",
      alt: "A forum, a conversation, notifications, and an inbox badge",
    },
  },
]
