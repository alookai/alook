export type StatusPreset = {
  emoji: string;
  text: string;
};

export const HUMAN_STATUS_PRESETS: readonly StatusPreset[] = [
  { emoji: "🎧", text: "Vibing" },
  { emoji: "🎮", text: "Gaming" },
  { emoji: "🦥", text: "Chillin'" },
  { emoji: "🍟", text: "Snack break" },
  { emoji: "📞", text: "On a call" },
  { emoji: "🚪", text: "Afk" },
  { emoji: "😴", text: "Do not disturb" },
];
