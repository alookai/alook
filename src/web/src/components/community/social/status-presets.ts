import { HUMAN_STATUS_PRESETS, type StatusPreset } from "@alook/shared"

export type { StatusPreset }

export const STATUS_PRESETS: readonly StatusPreset[] = HUMAN_STATUS_PRESETS

export function hasStatus(emoji: string | null | undefined, text: string | null | undefined): boolean {
  return Boolean(emoji || text)
}

export function matchingPreset(
  emoji: string | null | undefined,
  text: string | null | undefined,
): StatusPreset | undefined {
  return STATUS_PRESETS.find((p) => p.emoji === emoji && p.text === text)
}
