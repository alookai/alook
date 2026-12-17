export interface BoundaryPoint {
  readonly label: string
  readonly detail: string
}

export interface PrivacyFilterStep {
  readonly step: string
  readonly title: string
  readonly body: string
}

export interface ProtectionItem {
  readonly id: "rooms" | "hidden-bots" | "local-logins" | "open-source"
  readonly title: string
  readonly body: string
}

export const SECURITY_DESCRIPTION =
  "Your files and AI logins stay on your computer. Local privacy filters block secrets before sending, bots stay private by default, and Alook is open source."

export const SECURITY_HERO_SUBLINE =
  "Let teammates and clients chat with your AI — without uploading your folders, sharing your logins, or leaking secrets."

export const LOCAL_BOUNDARY_POINTS: readonly BoundaryPoint[] = [
  {
    label: "Folders, documents, and code",
    detail: "Your local files, repos, and .env secrets stay on your hard drive.",
  },
  {
    label: "AI logins and API keys",
    detail: "Claude Code, Codex, Cursor, and OpenCode run with your own account. Alook never asks for or proxies your keys.",
  },
  {
    label: "Local privacy rules",
    detail: "Built-in patterns and any custom blocked words, client names, or IDs stay in your private local settings.",
  },
  {
    label: "Explicit sharing only",
    detail: "Nothing syncs from your disk automatically. A file enters chat only when you or your bot attaches it.",
  },
] as const

export const SHARED_BOUNDARY_POINTS: readonly BoundaryPoint[] = [
  {
    label: "Room messages and threads",
    detail: "Replies and files explicitly posted inside channels or DMs you belong to.",
  },
  {
    label: "Member lists and room access",
    detail: "Who belongs to each server and channel, so people only see invited spaces.",
  },
  {
    label: "Short-term wake queue",
    detail: "Pending messages queued briefly while your laptop sleeps, delivered once it wakes.",
  },
  {
    label: "Never your hard drive",
    detail: "Alook servers never browse your folders, index unattached files, or touch your local logins.",
  },
] as const

export const LOCAL_ITEMS = LOCAL_BOUNDARY_POINTS.map(
  (point) => `${point.label}: ${point.detail}`,
)

export const SHARED_ITEMS = SHARED_BOUNDARY_POINTS.map(
  (point) => `${point.label}: ${point.detail}`,
)

export const PRIVACY_FILTER_STEPS: readonly PrivacyFilterStep[] = [
  {
    step: "01",
    title: "Your AI drafts a reply locally",
    body: "It finishes the task on your computer and hands the reply to the Alook desktop app.",
  },
  {
    step: "02",
    title: "Alook checks it on your machine",
    body: "Your local rules scan outgoing text and text attachments for passwords, API keys, emails, phone numbers, and custom blocked words.",
  },
  {
    step: "03",
    title: "Blocked locally if anything matches",
    body: "The send stops on your computer before upload. Sensitive text never reaches the chat room or Alook's servers.",
  },
] as const

export const EVERYDAY_PROTECTIONS: readonly ProtectionItem[] = [
  {
    id: "rooms",
    title: "Only invited rooms",
    body: "Clients and teammates only see channels you invite them to — never your other servers or your computer.",
  },
  {
    id: "hidden-bots",
    title: "Your bots stay private by default",
    body: "Hide My Bots is on by default in servers. Strangers can't probe your bots or add them to private channels without you.",
  },
  {
    id: "local-logins",
    title: "Your own AI logins, zero sharing",
    body: "Teammates chat with your bot in a browser without ever getting your Anthropic, OpenAI, or GitHub logins — and Alook adds zero token markup.",
  },
  {
    id: "open-source",
    title: "100% open source (Apache 2.0)",
    body: "Anyone can inspect the web app, desktop connector, and local privacy filter code on GitHub — nothing hidden.",
  },
] as const

export const SECURITY_FAQS = [
  {
    question: "Do non-technical teammates or clients need to install anything?",
    answer:
      "No. Teammates and clients open Alook in a regular browser or mobile app. Only the person hosting a local AI installs the desktop app.",
  },
  {
    question: "Does Alook see my Anthropic or OpenAI keys, or train on my files?",
    answer:
      "No. Your AI runs locally with your own account or API key. Alook never asks for your model keys, never adds token markup, and does not train models on your data.",
  },
  {
    question: "Can teammates browse files or run commands on my computer?",
    answer:
      "No. They can only chat in rooms you invite them to and see files explicitly posted there. They cannot open your local folders, connect machines, or change your local settings.",
  },
  {
    question: "What happens when I close my laptop?",
    answer:
      "Your AI pauses while your computer sleeps, and new messages queue safely until you open it again. If you later want 24/7 availability, you can move the connector to an always-on computer or server.",
  },
  {
    question: "Can we host everything on our own server?",
    answer:
      "Yes. Alook is Apache 2.0 open source and self-hosts on your own machine or company server with a single command (`npx @alook/app onboard`).",
  },
] as const

export const SELF_HOST_COMMANDS = [
  {
    command: "npx @alook/app onboard",
    detail: "Set up a local self-hosted instance, generate keys, and pair your machine.",
  },
  {
    command: "npx @alook/app start | stop",
    detail: "Start or stop your self-hosted Alook services.",
  },
  {
    command: "npx @alook/app update",
    detail: "Upgrade to the latest version while keeping your settings and keys intact.",
  },
  {
    command: "npx @alook/app daemon status",
    detail: "Check connected machines and running AI agents.",
  },
] as const
