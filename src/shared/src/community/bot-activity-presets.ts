
import type { AgentActivityState } from "./cli-contract";

export type BotActivityPreset = { emoji: string; text: string };

export const BOT_ACTIVITY_PRESETS: Record<
  Exclude<AgentActivityState, "running">,
  BotActivityPreset
> = {
  idle: { emoji: "💤", text: "Idle" },
  starting: { emoji: "🌀", text: "Waking up" },
  stopping: { emoji: "🌙", text: "Wrapping up" },
};

export const RUNNING_PRESETS: BotActivityPreset[] = [
  { emoji: "⚡", text: "Working" },
  { emoji: "🛠️", text: "Cooking" },
  { emoji: "🧠", text: "Thinking" },
  { emoji: "🔧", text: "Tinkering" },
  { emoji: "🚀", text: "Building" },
  { emoji: "🔥", text: "Crafting" },
];

/**
 * Retired running presets kept solely for backward-compatible recognition of
 * persisted D1 bot statuses and in-flight frames from older daemons. Never
 * emitted by `pickBotActivityPreset`.
 */
export const LEGACY_RUNNING_PRESETS: ReadonlyArray<BotActivityPreset> = [
  { emoji: "⚡", text: "Working on it" },
  { emoji: "🧠", text: "Thinking hard" },
  { emoji: "🚀", text: "On it" },
  { emoji: "🔥", text: "In the zone" },
];

export const BOT_ACTIVITY_STATUS_PAIRS: ReadonlyArray<BotActivityPreset> = [
  BOT_ACTIVITY_PRESETS.idle,
  BOT_ACTIVITY_PRESETS.starting,
  BOT_ACTIVITY_PRESETS.stopping,
  ...RUNNING_PRESETS,
  ...LEGACY_RUNNING_PRESETS,
];

/**
 * True iff (emoji, text) is a known bot-activity preset — i.e. the activity
 * pipeline owns this pill and may overwrite it. A null pair (no status set) and
 * any owner-set custom status return false, so both are left untouched.
 */
export function isBotActivityStatus(emoji: string | null, text: string | null): boolean {
  if (emoji === null && text === null) return false;
  return BOT_ACTIVITY_STATUS_PAIRS.some((p) => p.emoji === emoji && p.text === text);
}

export function isBotActivityRunning(
  emoji: string | null | undefined,
  text: string | null | undefined,
): boolean {
  return (
    RUNNING_PRESETS.some((p) => p.emoji === emoji && p.text === text)
    || LEGACY_RUNNING_PRESETS.some((p) => p.emoji === emoji && p.text === text)
  );
}

export function isBotActivityActive(
  emoji: string | null | undefined,
  text: string | null | undefined,
): boolean {
  return (
    (emoji === BOT_ACTIVITY_PRESETS.starting.emoji && text === BOT_ACTIVITY_PRESETS.starting.text)
    || (emoji === BOT_ACTIVITY_PRESETS.stopping.emoji && text === BOT_ACTIVITY_PRESETS.stopping.text)
    || isBotActivityRunning(emoji, text)
  );
}

export function pickBotActivityPreset(
  state: AgentActivityState,
  seed: number
): BotActivityPreset {
  if (state === "running") {
    const i = Math.floor(seed * RUNNING_PRESETS.length) % RUNNING_PRESETS.length;
    return RUNNING_PRESETS[i]!;
  }
  return BOT_ACTIVITY_PRESETS[state];
}
