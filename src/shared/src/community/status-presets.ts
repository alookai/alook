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

export function pickMaskedBotStatus(botUserId: string): {
  statusEmoji: string;
  statusText: string;
} {
  let hash = 0x811c9dc5;
  for (let i = 0; i < botUserId.length; i += 1) {
    hash ^= botUserId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const preset = HUMAN_STATUS_PRESETS[hash % HUMAN_STATUS_PRESETS.length]!;
  return { statusEmoji: preset.emoji, statusText: preset.text };
}

export function isHiddenServerBotRow(row: {
  isBot?: boolean | null;
  userIsBot?: boolean | null;
  ownerHideMyBots?: boolean | null;
}): boolean {
  const isBot = row.isBot === true || row.userIsBot === true;
  return isBot && row.ownerHideMyBots !== false;
}
