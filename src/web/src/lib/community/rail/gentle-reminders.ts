"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  backendLabel,
  isPrimaryPoolLimit,
  quotaBucketIdentity,
  remainingPercent,
  selectMostConstrainedLimit,
} from "@/components/community/bots/bot-quota-summary"
import { useMachines, type MachineBackendQuota, type MachineSummary } from "@/hooks/community/use-machines"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { machineName } from "@/lib/community/bots/machine-name"

const LOW_CLI_QUOTA_THRESHOLD_PERCENT = 5
const GENTLE_REMINDER_DISMISS_STORAGE_PREFIX = "community:railGentleRemindersDismissed:"

const MAX_DISMISSED_ENTRIES = 64
const MAX_EXPIRY_TIMER_MS = 24 * 60 * 60 * 1000

export type RailGentleReminder = {
  readonly id: string
  readonly kind: "cli_quota_low"
  readonly dismissKey: string
  readonly expiresAtMs: number | null
  readonly title: string
  readonly machineName: string
  readonly remainingPercent: number
  readonly quotaEntry: MachineBackendQuota
  readonly actionLabel: string
  readonly actionHref: string
}

type DismissedMap = Record<string, number | null>

export function gentleReminderDismissStorageKey(accountId: string): string {
  return `${GENTLE_REMINDER_DISMISS_STORAGE_PREFIX}${accountId}`
}

function pruneDismissedMap(map: DismissedMap, nowMs: number): DismissedMap {
  return Object.fromEntries(
    Object.entries(map)
      .filter(([, exp]) => exp === null || (typeof exp === "number" && Number.isFinite(exp) && exp > nowMs))
      .slice(-MAX_DISMISSED_ENTRIES),
  )
}

export function readDismissedGentleReminders(accountId: string, nowMs = Date.now()): DismissedMap {
  try {
    const raw = window.localStorage.getItem(gentleReminderDismissStorageKey(accountId))
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const cleaned = pruneDismissedMap(parsed as DismissedMap, nowMs)
    if (Object.keys(cleaned).length !== Object.keys(parsed as DismissedMap).length) {
      writeDismissedGentleReminders(accountId, cleaned, nowMs)
    }
    return cleaned
  } catch {
    return {}
  }
}

export function writeDismissedGentleReminders(accountId: string, map: DismissedMap, nowMs = Date.now()): void {
  try {
    const key = gentleReminderDismissStorageKey(accountId)
    const cleaned = pruneDismissedMap(map, nowMs)
    if (Object.keys(cleaned).length === 0) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, JSON.stringify(cleaned))
  } catch {}
}

function parseResetMs(resetsAt: string | undefined): number | null {
  if (!resetsAt) return null
  const parsed = Date.parse(resetsAt)
  return Number.isFinite(parsed) ? parsed : null
}

export function collectLowQuotaReminders(
  machines: readonly MachineSummary[],
  nowMs = Date.now(),
): RailGentleReminder[] {
  const reminders: RailGentleReminder[] = []
  for (const machine of machines) {
    const entries = machine.quota
    if (!entries?.length) continue
    const hasExplicitCodex = entries.some(
      ({ scope }) => scope.agentBackendId === "codex-app" || scope.agentBackendId === "codex-cli",
    )
    const labelOfMachine = machineName(machine)

    for (const entry of entries) {
      const backendId = entry.scope.agentBackendId
      if (backendId === "codex" && hasExplicitCodex) continue
      if (entry.capability !== "supported") continue
      if (entry.snapshot.status !== "available" && entry.snapshot.status !== "stale") continue

      const lowPrimaryLimits = entry.snapshot.limits.filter((limit) => {
        if (!isPrimaryPoolLimit(limit)) return false
        const resetMs = parseResetMs(limit.resetsAt)
        return (resetMs === null || resetMs > nowMs) && remainingPercent(limit) < LOW_CLI_QUOTA_THRESHOLD_PERCENT
      })
      const mostConstrained = selectMostConstrainedLimit(lowPrimaryLimits)
      if (!mostConstrained) continue

      const id = `cli_quota_low:${machine.id}:${backendId}`
      const bucketId = quotaBucketIdentity(mostConstrained).replaceAll("\u0000", "|")
      reminders.push({
        id,
        kind: "cli_quota_low",
        dismissKey: `${id}:${bucketId}:${mostConstrained.resetsAt ?? "none"}`,
        expiresAtMs: parseResetMs(mostConstrained.resetsAt),
        title: backendLabel(backendId),
        machineName: labelOfMachine,
        remainingPercent: remainingPercent(mostConstrained),
        quotaEntry: entry,
        actionLabel: "View usage",
        actionHref: "/c/me/bots",
      })
    }
  }

  return reminders.toSorted((a, b) =>
    (a.remainingPercent - b.remainingPercent)
    || ((a.expiresAtMs ?? Number.POSITIVE_INFINITY) - (b.expiresAtMs ?? Number.POSITIVE_INFINITY))
    || a.id.localeCompare(b.id),
  )
}

export function useRailGentleReminders(enabled: boolean): {
  reminders: readonly RailGentleReminder[]
  dismiss: (reminder: RailGentleReminder) => void
} {
  const accountId = useOptionalCommunityDbRegistry()?.accountId ?? "anon"
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [dismissedOverride, setDismissedOverride] = useState<{ accountId: string; map: DismissedMap } | null>(null)
  const dismissedMap = useMemo<DismissedMap>(
    () => !enabled
      ? {}
      : dismissedOverride?.accountId === accountId
        ? dismissedOverride.map
        : readDismissedGentleReminders(accountId, nowMs),
    [accountId, dismissedOverride, enabled, nowMs],
  )

  const { machines } = useMachines({ enabled })
  const rawReminders = useMemo(() => (enabled ? collectLowQuotaReminders(machines, nowMs) : []), [enabled, machines, nowMs])
  const reminders = useMemo(
    () => rawReminders.filter((item) => {
      const dismissedUntil = dismissedMap[item.dismissKey]
      return dismissedUntil === undefined || (dismissedUntil !== null && dismissedUntil <= nowMs)
    }),
    [dismissedMap, nowMs, rawReminders],
  )

  useEffect(() => {
    if (!enabled || rawReminders.length === 0) return
    const nextResetMs = rawReminders.reduce<number | null>(
      (earliest, item) => item.expiresAtMs !== null && (earliest === null || item.expiresAtMs < earliest) ? item.expiresAtMs : earliest,
      null,
    )
    if (nextResetMs === null) return
    const delayMs = nextResetMs - Date.now() + 50
    if (delayMs <= 0 || delayMs > MAX_EXPIRY_TIMER_MS) return
    const timer = window.setTimeout(() => {
      const nextNow = Date.now()
      setNowMs(nextNow)
      setDismissedOverride((prev) => {
        if (prev?.accountId !== accountId) return null
        const pruned = pruneDismissedMap(prev.map, nextNow)
        writeDismissedGentleReminders(accountId, pruned, nextNow)
        return { accountId, map: pruned }
      })
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [accountId, enabled, rawReminders])

  const dismiss = useCallback((reminder: RailGentleReminder) => {
    const currentNow = Date.now()
    setDismissedOverride((prev) => {
      const base = prev?.accountId === accountId ? prev.map : readDismissedGentleReminders(accountId, currentNow)
      const next = pruneDismissedMap({ ...base, [reminder.dismissKey]: reminder.expiresAtMs }, currentNow)
      writeDismissedGentleReminders(accountId, next, currentNow)
      return { accountId, map: next }
    })
  }, [accountId])

  return { reminders, dismiss }
}
