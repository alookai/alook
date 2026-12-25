export const NON_CHAT_SYSTEM_MESSAGE_TYPES = ["system", "thread_created"] as const;

export type NonChatSystemMessageType = (typeof NON_CHAT_SYSTEM_MESSAGE_TYPES)[number];

export function isSystemMessageType(
  type: string | null | undefined,
): type is NonChatSystemMessageType {
  return type === "system" || type === "thread_created";
}
