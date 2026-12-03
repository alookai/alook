import { useEffect, useState } from "react"
import {
  COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS,
  COMMUNITY_MACHINE_STALE_AFTER_MS,
} from "@ameyateams/shared"

export type MachinePresence = "online" | "stale" | "offline" | "unknown"

export function machinePresence(
  status: "online" | "offline" | undefined,
  lastSeenAt: string | null | undefined,
  now: number,
): MachinePresence {
  if (status === undefined) return "unknown"
  if (status === "offline") return "offline"
  const seen = lastSeenAt ? Date.parse(lastSeenAt) : Number.NaN
  if (Number.isNaN(seen)) return "online"
  const age = now - seen
  if (age >= COMMUNITY_MACHINE_OFFLINE_THRESHOLD_MS) return "offline"
  if (age >= COMMUNITY_MACHINE_STALE_AFTER_MS) return "stale"
  return "online"
}

export const MACHINE_PRESENCE_LABEL: Record<MachinePresence, string> = {
  online: "Online",
  stale: "Stale",
  offline: "Offline",
  unknown: "Status unknown",
}

export function formatLastSeen(lastSeenAt: string, now: number): string {
  const seen = Date.parse(lastSeenAt)
  if (Number.isNaN(seen)) return ""
  const seconds = Math.max(0, Math.floor((now - seen) / 1000))
  if (seconds < 15) return "Just now"
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

export function useNow(intervalMs: number): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(id)
  }, [intervalMs])
  return now
}
