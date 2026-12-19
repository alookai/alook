"use client"

import {
  SELF_UPDATE_MIN_DAEMON_VERSION,
  isPresenceOnline,
  parseReleaseVersion,
  releaseVersionGte,
} from "@alook/shared"
import type { MachineSummary } from "@/hooks/community/use-machines"
import { apiFetch, type ApiRequestOptions } from "@/lib/api/client"

const STORAGE_KEY_PREFIX = "alook:daemon-update-check"
export const MACHINE_UPDATE_REQUEST_TIMEOUT_MS = 15_000

export function daemonUpdateStorageKey(userId: string): string {
  return `${STORAGE_KEY_PREFIX}:${userId}`
}

export function eligibleDaemonUpdateMachines<T extends Pick<MachineSummary, "id" | "status" | "daemonVersion">>(
  machines: readonly T[],
  latestDaemonVersion: string,
): T[] {
  if (!parseReleaseVersion(latestDaemonVersion)) return []
  return machines.filter((machine) => {
    const currentVersion = machine.daemonVersion
    if (!isPresenceOnline(machine.status) || !currentVersion || !parseReleaseVersion(currentVersion)) {
      return false
    }
    return releaseVersionGte(currentVersion, SELF_UPDATE_MIN_DAEMON_VERSION)
      && !releaseVersionGte(currentVersion, latestDaemonVersion)
  })
}

export async function requestMachineUpdate(machineId: string, options?: ApiRequestOptions): Promise<void> {
  const timeoutSignal = AbortSignal.timeout(MACHINE_UPDATE_REQUEST_TIMEOUT_MS)
  const signal = options?.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal
  await apiFetch<{ dispatched: true }>(`/api/community/machines/${machineId}/update`, {
    ...options,
    method: "POST",
    signal,
  })
}
