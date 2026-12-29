import type { BotTemplateId } from "@alook/shared/bot-templates"

export type BotRoleTemplateId = BotTemplateId

export interface BotRoleUiMeta {
  readonly id: BotRoleTemplateId
  readonly role: string
  readonly avatarSeed: string
  readonly statusEmoji: string
  readonly statusText: string
  readonly shortSummary: string
  readonly tags: readonly [string, string, string]
}

export const BOT_ROLE_UI_META: readonly BotRoleUiMeta[] = [
  {
    id: "design-frontend",
    role: "Design & Frontend",
    avatarSeed: "role-design-studio",
    statusEmoji: "🎨",
    statusText: "Visual previews",
    shortSummary: "UI design, visual previews, and frontend code.",
    tags: ["UI polish", "Visual diffs", "Frontend"],
  },
  {
    id: "architect-backend",
    role: "Architect & Backend",
    avatarSeed: "role-architect-backend",
    statusEmoji: "🧱",
    statusText: "Systems & PRs",
    shortSummary: "System design, backend code, tests, and code review.",
    tags: ["Architecture", "Code review", "Tests"],
  },
  {
    id: "ops-monitoring",
    role: "Ops & Monitoring",
    avatarSeed: "role-ops-monitoring",
    statusEmoji: "📡",
    statusText: "Live ops",
    shortSummary: "Live logs, alerts, daily digests, and speed checks.",
    tags: ["Alerts", "Daily digest", "Performance"],
  },
  {
    id: "personal-assistant",
    role: "Personal Assistant",
    avatarSeed: "role-personal-assistant",
    statusEmoji: "✉️",
    statusText: "Daily helper",
    shortSummary: "Email drafts, tidy files, notes, and daily reminders.",
    tags: ["Email", "Local files", "Reminders"],
  },
  {
    id: "content-writer",
    role: "Content Writer",
    avatarSeed: "role-writer-press",
    statusEmoji: "✍️",
    statusText: "Drafts & docs",
    shortSummary: "Blog posts, landing pages, docs, and release notes.",
    tags: ["Blog & copy", "Docs", "Release notes"],
  },
] as const

export function findBotRoleUiMeta(
  id: BotRoleTemplateId | null | undefined,
): BotRoleUiMeta | undefined {
  if (!id) return undefined
  return BOT_ROLE_UI_META.find((item) => item.id === id)
}

export async function loadBotTemplateMemoryMd(
  id: BotRoleTemplateId,
): Promise<string | undefined> {
  const { getBotTemplateById } = await import("@alook/shared/bot-templates")
  return getBotTemplateById(id)?.memoryMd
}
