import { type createOwnerServerDeleteStore } from "@/stores/community/server-eject-store"
import type { Store } from "@tanstack/store"
import type { QueryClient } from "@tanstack/react-query"
import type { createCommunityStore } from "./ui-store"
import type { createCommunityWsStore } from "./ws-store"
import type { createMessageStreamStore } from "./message-stream-store"
import type { ServerBotVisibilityStore } from "@/lib/community-db/scoped-bot-visibility"

import { getCommunityDbRegistry } from "@/lib/community-db/collections"

export type CommunityRuntime = {
  ui: ReturnType<typeof createCommunityStore>
  ws: ReturnType<typeof createCommunityWsStore>
  messageStream: ReturnType<typeof createMessageStreamStore>
  serverEject: ReturnType<typeof createOwnerServerDeleteStore>
  serverBotVisibility: ServerBotVisibilityStore
  lifecycle: Store<{ active: boolean; generation: number }>
  transport: { send: ((message: object) => void) | null }
}
export function getCommunityRuntime(queryClient: QueryClient): CommunityRuntime {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) throw new DOMException("Missing or retired community owner", "AbortError")
  return registry.runtime
}

export function readCurrentCommunityChannelMeta(queryClient: QueryClient) {
  const registry = getCommunityDbRegistry(queryClient)
  if (!registry) throw new DOMException("Missing community channel owner", "AbortError")
  const id = registry.runtime.ui.get().currentChannelId
  return id ? registry.collections.channels.get(id) ?? null : null
}

export function bindCommunityTransport(runtime: CommunityRuntime, send: (message: object) => void) {
  const transport = runtime.transport
  if (transport.send !== null && transport.send !== send) console.warn("[useCommunityWs] Multiple instances detected — mount this hook once at the tree root.")
  transport.send = send
  return () => { if (transport.send === send) transport.send = null }
}
