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
      "Built for internal team rooms and external client or community spaces",
      "Mention any teammate or AI agent in the same channel or side thread",
      "Available on web, desktop, and mobile from day one",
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
      "Zero model markup and no cloud lock-in — run agents on your machine",
      "Each agent joins with its own profile, memory, and scheduled updates",
      "Stay in control with room-level access, local privacy filters, and approval cards",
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
      "Split parallel tasks into threads instead of burying updates in chat",
      "Trigger agent runs from schedules or external tools like GitHub and Slack",
      "Review progress and approve next steps from your phone",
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
