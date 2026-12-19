import type { QueryClient } from "@tanstack/react-query"
import type { CommunityMachineUpdateStatus, DaemonUpdateStatusCode } from "@alook/shared"
import type { PresenceMachineEventContext } from "./handler-context"

type MachineUpdateStatusListener = (event: CommunityMachineUpdateStatus) => void

const listenersByClient = new WeakMap<QueryClient, Set<MachineUpdateStatusListener>>()

export function formatDaemonUpdateStatusMessage(code: DaemonUpdateStatusCode): string {
  switch (code) {
    case "permission_denied":
      return "Permission denied — check npm permissions or update manually on this machine."
    case "not_newer":
      return "The new version is still propagating on npm. Wait a minute and try again."
    case "npm_not_found":
      return "npm was not found on this machine. Install Node/npm or update manually."
    case "network_error":
      return "Network error while downloading the update. Check connectivity and try again."
    case "helper_timeout":
      return "Update didn’t finish in time. Try again or update manually on this machine."
    case "ownership_mismatch":
      return "Connector restarted before the update started. Try again."
    case "node_unsupported":
      return "This machine’s Node.js version is unsupported for this update."
    case "rollback_ready":
      return "Update failed to start and rolled back to the previous version."
    case "replacement_failed":
      return "The updated connector couldn’t start. Check logs or update manually."
    case "helper_started":
      return "Update started."
    case "update_failed":
      return "Update didn’t finish. Try again or update manually on this machine."
  }
}

export function subscribeMachineUpdateStatus(
  queryClient: QueryClient,
  listener: MachineUpdateStatusListener,
): () => void {
  let listeners = listenersByClient.get(queryClient)
  if (!listeners) {
    listeners = new Set()
    listenersByClient.set(queryClient, listeners)
  }
  listeners.add(listener)
  return () => {
    listeners?.delete(listener)
    if (listeners && listeners.size === 0) listenersByClient.delete(queryClient)
  }
}

export function handleMachineUpdateStatus(
  event: CommunityMachineUpdateStatus,
  { queryClient }: PresenceMachineEventContext,
): void {
  const listeners = listenersByClient.get(queryClient)
  if (!listeners || listeners.size === 0) return
  for (const listener of [...listeners]) {
    try {
      listener(event)
    } catch {}
  }
}
