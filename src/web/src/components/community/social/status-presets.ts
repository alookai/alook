import { HUMAN_STATUS_PRESETS, type StatusPreset } from "@alook/shared"
import * as m from "#paraglide/messages"

export type { StatusPreset }

export const STATUS_PRESETS: readonly StatusPreset[] = HUMAN_STATUS_PRESETS

export function getStatusPresetLabel(text: string): string {
  switch (text) {
    case "Vibing": return m.community_social_status_preset_vibing()
    case "Gaming": return m.community_social_status_preset_gaming()
    case "Chillin'": return m.community_social_status_preset_chillin()
    case "Snack break": return m.community_social_status_preset_snack_break()
    case "On a call": return m.community_social_status_preset_on_a_call()
    case "Afk": return m.community_social_status_preset_afk()
    case "Do not disturb": return m.community_social_status_preset_dnd()
    default: return text
  }
}

export function hasStatus(emoji: string | null | undefined, text: string | null | undefined): boolean {
  return Boolean(emoji || text)
}

export function matchingPreset(
  emoji: string | null | undefined,
  text: string | null | undefined,
): StatusPreset | undefined {
  return STATUS_PRESETS.find((p) => p.emoji === emoji && p.text === text)
}
