import type { BotTemplateId } from "@alook/shared/bot-templates"
import * as m from "#paraglide/messages"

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
    get role() { return m.community_bots_roles_design_role() },
    avatarSeed: "role-design-studio",
    statusEmoji: "🎨",
    get statusText() { return m.community_bots_roles_design_status() },
    get shortSummary() { return m.community_bots_roles_design_summary() },
    get tags(): readonly [string, string, string] {
      return [
        m.community_bots_roles_design_tag_ui(),
        m.community_bots_roles_design_tag_diffs(),
        m.community_bots_roles_design_tag_frontend(),
      ]
    },
  },
  {
    id: "architect-backend",
    get role() { return m.community_bots_roles_architect_role() },
    avatarSeed: "role-architect-backend",
    statusEmoji: "🧱",
    get statusText() { return m.community_bots_roles_architect_status() },
    get shortSummary() { return m.community_bots_roles_architect_summary() },
    get tags(): readonly [string, string, string] {
      return [
        m.community_bots_roles_architect_tag_arch(),
        m.community_bots_roles_architect_tag_review(),
        m.community_bots_roles_architect_tag_tests(),
      ]
    },
  },
  {
    id: "ops-monitoring",
    get role() { return m.community_bots_roles_ops_role() },
    avatarSeed: "role-ops-monitoring",
    statusEmoji: "📡",
    get statusText() { return m.community_bots_roles_ops_status() },
    get shortSummary() { return m.community_bots_roles_ops_summary() },
    get tags(): readonly [string, string, string] {
      return [
        m.community_bots_roles_ops_tag_alerts(),
        m.community_bots_roles_ops_tag_digest(),
        m.community_bots_roles_ops_tag_perf(),
      ]
    },
  },
  {
    id: "personal-assistant",
    get role() { return m.community_bots_roles_assistant_role() },
    avatarSeed: "role-personal-assistant",
    statusEmoji: "✉️",
    get statusText() { return m.community_bots_roles_assistant_status() },
    get shortSummary() { return m.community_bots_roles_assistant_summary() },
    get tags(): readonly [string, string, string] {
      return [
        m.common_email(),
        m.community_bots_roles_assistant_tag_files(),
        m.community_bots_roles_assistant_tag_reminders(),
      ]
    },
  },
  {
    id: "content-writer",
    get role() { return m.community_bots_roles_writer_role() },
    avatarSeed: "role-writer-press",
    statusEmoji: "✍️",
    get statusText() { return m.community_bots_roles_writer_status() },
    get shortSummary() { return m.community_bots_roles_writer_summary() },
    get tags(): readonly [string, string, string] {
      return [
        m.community_bots_roles_writer_tag_blog(),
        m.community_shell_onboarding_docs(),
        m.changelog_release_notes(),
      ]
    },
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
