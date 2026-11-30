import { PRIVATE_EVENT_MESSAGE_TYPE } from "@alook/shared"

export type MessageWireType = {
  type: "chat" | "system" | "question"
  systemKind?: "thread" | "private_event"
}

export function projectMessageWireType(
  type: string | null | undefined,
): MessageWireType {
  if (type === "thread_created") {
    return { type: "system", systemKind: "thread" }
  }
  if (type === PRIVATE_EVENT_MESSAGE_TYPE) {
    return { type: "system", systemKind: "private_event" }
  }
  if (type === "system") return { type: "system" }
  if (type === "question") return { type: "question" }
  return { type: "chat" }
}
