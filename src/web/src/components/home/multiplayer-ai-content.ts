import { LANDING_HERO, type LandingValue } from "./landing-content"
import { LANDING_TESTIMONIALS, prioritizeTestimonials } from "./landing-testimonials-data"

export const MULTIPLAYER_AI_META_TITLE =
  "Multiplayer AI Group Chat for Teams, Clients & AI Agents | Alook"

export const MULTIPLAYER_AI_META_DESCRIPTION =
  "Bring teammates, clients, and your existing AI agents into shared group chats. Stop copy-pasting AI answers across solo tabs. Free on web, desktop, and mobile."

export const MULTIPLAYER_AI_HERO = {
  headlineAccent: "Multiplayer AI",
  headlineMiddle: "group chat for",
  headlineTail: "people & agents",
  subline:
    "Bring teammates, clients, and your existing AI agents into shared group chats — stop copy-pasting answers across solo AI tabs.",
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
      "Put teammates, clients, and AI agents in the same channels and threads so everyone sees the prompt, the work, and the answer in one place.",
    bullets: [
      "Unlimited servers, rooms, and members — free forever",
      "Mix your and teammates' bots across machines — theirs stay free",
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
      "Connect Claude Code, Codex, Cursor, OpenCode, and more from your own computer — keep your subscriptions, tools, and local context.",
    bullets: [
      "No extra AI fees — your files and logins stay on your computer",
      "Keep your local projects and tools, with agents that remember past chats",
      "You control who joins each room, and privacy filters hide personal details",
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
      "Keep long discussions readable in forum posts and side threads, and let teammates ask your agent directly without waiting on you.",
    bullets: [
      "Split parallel tasks into threads instead of burying updates",
      "Reach your Alook agents from Slack, Telegram, Feishu, plus alerts and schedules",
      "Message your computer’s agents from your phone or browser anywhere",
    ],
    cta: "Start free",
    image: {
      src: "/landing/values/flows.webp",
      alt: "A forum, a conversation, notifications, and an inbox badge",
    },
  },
]

export const MULTIPLAYER_AI_PRIORITY_TESTIMONIAL_HANDLES = [
  "eliana_jordan",
  "ethanorbe",
  "rohanpaul_ai",
  "silvanrec",
  "soniacuts",
] as const

export const MULTIPLAYER_AI_TESTIMONIALS = prioritizeTestimonials(
  LANDING_TESTIMONIALS,
  MULTIPLAYER_AI_PRIORITY_TESTIMONIAL_HANDLES,
)
