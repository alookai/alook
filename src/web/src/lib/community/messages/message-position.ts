export type MessagePositionState = "pending" | "ready" | "empty" | "error"

export type MessageNeighborhood = {
  page: object
  older: boolean
  newer: boolean
  olderCursor?: string | null
  newerCursor?: string | null
  atCapacity?: boolean
  headPageKey?: string | null
  tailPageKey?: string | null
}

export type MessageRequestResult =
  | { status: "success"; window: object; windowState?: (window: object | undefined) => "pending" | "ready" | "retired" }
  | { status: "error" | "retired" | "missing" }

export type MessageRequest =
  | { accepted: false }
  | { accepted: true; completed: Promise<MessageRequestResult>; cancel?: () => void }
