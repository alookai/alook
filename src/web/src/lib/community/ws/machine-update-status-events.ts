import type { QueryClient } from "@tanstack/react-query"
import type { CommunityMachineUpdateStatus, DaemonUpdateStatusCode } from "@alook/shared"
import type { PresenceMachineEventContext } from "./handler-context"

export const DAEMON_UPDATE_TIMEOUT_MS = 180_000
export const MACHINE_UPDATE_REQUEST_TIMEOUT_MS = 15_000

const DAEMON_UPDATE_STATUS_MESSAGES: Readonly<Record<DaemonUpdateStatusCode, string>> = {
  permission_denied: "Permission denied — check npm permissions or update manually on this machine.",
  not_newer: "The new version is still propagating on npm. Wait a minute and try again.",
  npm_not_found: "npm was not found on this machine. Install Node/npm or update manually.",
  network_error: "Network error while downloading the update. Check connectivity and try again.",
  helper_timeout: "Update didn’t finish in time. Try again or update manually on this machine.",
  ownership_mismatch: "Connector restarted before the update started. Try again.",
  node_unsupported: "This machine’s Node.js version is unsupported for this update.",
  rollback_ready: "Update failed to start and rolled back to the previous version.",
  replacement_failed: "The updated connector couldn’t start. Check logs or update manually.",
  helper_started: "Update started.",
  update_failed: "Update didn’t finish. Try again or update manually on this machine.",
}

export function formatDaemonUpdateStatusMessage(code: DaemonUpdateStatusCode): string {
  return DAEMON_UPDATE_STATUS_MESSAGES[code]
}

type MachineUpdateStatusListener = (event: CommunityMachineUpdateStatus) => void
const listenersByClient = new WeakMap<QueryClient, Set<MachineUpdateStatusListener>>()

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
    try { listener(event) } catch {}
  }
}
