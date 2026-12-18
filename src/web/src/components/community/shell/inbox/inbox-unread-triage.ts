import { useSyncExternalStore } from "react"
import { isPresenceOnline } from "@alook/shared"
import { firstHealthyRuntimeId, normalizeRuntimes, type MachineSummary } from "@/lib/community/bots/machines"
import { readNavigationMemory, subscribeNavigationMemory, writeNavigationMemory } from "@/lib/community/navigation/navigation-memory"

export const INBOX_TRIAGE_MIN_UNREAD_CARDS = 8
export const INBOX_TRIAGE_ENTRY_KEY = "__inbox_triage__"
export const INBOX_TRIAGE_THREAD_TITLE = "Sort out my inbox"
export const INBOX_TRIAGE_PROMPT =
  "Check my unread conversations in Alook and help me sort them out. Put anything urgent or needing my reply or decision at the top, group the rest into a quick FYI summary, and keep clickable refs so I can jump straight in. Don't mark anything read or send any replies until I confirm."
const INBOX_TRIAGE_MUTED_PREFIX = "community:inboxTriageMuted:"

export type InboxTriageProps = {
  available: boolean
  pending?: boolean
  error?: string | null
  onAccept?: () => void
  onDismiss?: () => void
  onMute?: () => void
}

export const inboxTriageMutedKey = (accountId: string): string => `${INBOX_TRIAGE_MUTED_PREFIX}${accountId}`
export const isInboxTriageMuted = (accountId: string): boolean => !accountId || readNavigationMemory(inboxTriageMutedKey(accountId)) === "1"
export const muteInboxTriage = (accountId: string): void => { if (accountId) writeNavigationMemory(inboxTriageMutedKey(accountId), "1") }
export const useInboxTriageMuted = (accountId: string): boolean =>
  useSyncExternalStore(subscribeNavigationMemory, () => isInboxTriageMuted(accountId), () => true)

export function pickOnlineWorkMachine(machines: readonly MachineSummary[]): MachineSummary | null {
  let firstWithRuntime: MachineSummary | null = null
  let firstOnline: MachineSummary | null = null
  for (const machine of machines) {
    if (!isPresenceOnline(machine.status)) continue
    const runtimes = normalizeRuntimes(machine)
    if (firstHealthyRuntimeId(runtimes)) return machine
    if (!firstWithRuntime && runtimes.length > 0) firstWithRuntime = machine
    if (!firstOnline) firstOnline = machine
  }
  return firstWithRuntime ?? firstOnline
}
