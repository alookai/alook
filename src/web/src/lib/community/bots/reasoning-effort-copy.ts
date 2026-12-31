import { formatReasoningEffortLabel } from "@alook/shared"
import {
  community_bots_reasoning_effort_extra_high,
} from "#paraglide/messages/community_bots_reasoning_effort_extra_high"
import { community_bots_reasoning_effort_high } from "#paraglide/messages/community_bots_reasoning_effort_high"
import { community_bots_reasoning_effort_low } from "#paraglide/messages/community_bots_reasoning_effort_low"
import { community_bots_reasoning_effort_medium } from "#paraglide/messages/community_bots_reasoning_effort_medium"
import {
  community_bots_reasoning_effort_minimal,
} from "#paraglide/messages/community_bots_reasoning_effort_minimal"

const REASONING_EFFORT_COPY: ReadonlyMap<string, () => string> = new Map([
  ["minimal", community_bots_reasoning_effort_minimal],
  ["low", community_bots_reasoning_effort_low],
  ["medium", community_bots_reasoning_effort_medium],
  ["high", community_bots_reasoning_effort_high],
  ["xhigh", community_bots_reasoning_effort_extra_high],
])

export function getReasoningEffortLabel(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) return ""
  const getter = REASONING_EFFORT_COPY.get(trimmed.toLowerCase())
  return getter ? getter() : formatReasoningEffortLabel(trimmed)
}
