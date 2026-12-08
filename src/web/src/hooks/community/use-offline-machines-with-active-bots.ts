"use client"

import { useEffect, useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { isPresenceOnline } from "@alook/shared"
import { botsOptions } from "@/lib/community/bots/bots"
import { machinesOptions, type MachineSummary } from "@/lib/community/bots/machines"
import { machineName } from "@/lib/community/bots/machine-name"

export const OFFLINE_MACHINE_ALERT_GRACE_MS = 3 * 60 * 1000

const EMPTY_MACHINES: readonly MachineSummary[] = Object.freeze([])
const EMPTY_BOTS: readonly { machineId: string; isActive?: boolean }[] = Object.freeze([])

export interface OfflineMachineWithActiveBots {
  readonly machine: MachineSummary
  readonly activeBotCount: number
}

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function machineOfflineSinceMs(machine: MachineSummary): number | null {
  return parseIsoMs(machine.lastSeenAt) ?? parseIsoMs(machine.createdAt)
}

function collectOfflineActiveBotEntries(
  machines: readonly MachineSummary[],
  bots: readonly { machineId: string; isActive?: boolean }[],
): OfflineMachineWithActiveBots[] {
  const activeCountByMachine = new Map<string, number>()
  for (const bot of bots) {
    if (bot.isActive === false || !bot.machineId) continue
    activeCountByMachine.set(bot.machineId, (activeCountByMachine.get(bot.machineId) ?? 0) + 1)
  }

  const entries: OfflineMachineWithActiveBots[] = []
  for (const machine of machines) {
    if (machine.status === undefined || isPresenceOnline(machine.status)) continue
    const activeBotCount = activeCountByMachine.get(machine.id) ?? 0
    if (activeBotCount === 0) continue
    entries.push({ machine, activeBotCount })
  }
  return entries
}

export function selectOfflineMachinesWithActiveBots(
  machines: readonly MachineSummary[],
  bots: readonly { machineId: string; isActive?: boolean }[],
  nowMs: number,
  graceMs: number = OFFLINE_MACHINE_ALERT_GRACE_MS,
): OfflineMachineWithActiveBots[] {
  const affected = collectOfflineActiveBotEntries(machines, bots).filter(({ machine }) => {
    const sinceMs = machineOfflineSinceMs(machine)
    if (sinceMs === null) return true
    return nowMs - sinceMs >= graceMs
  })

  affected.sort((a, b) => {
    const timeDelta = (parseIsoMs(b.machine.lastSeenAt) ?? Number.NEGATIVE_INFINITY)
      - (parseIsoMs(a.machine.lastSeenAt) ?? Number.NEGATIVE_INFINITY)
    if (timeDelta !== 0) return timeDelta
    return machineName(a.machine).localeCompare(machineName(b.machine))
  })
  return affected
}

export function nextOfflineAlertDelayMs(
  machines: readonly MachineSummary[],
  bots: readonly { machineId: string; isActive?: boolean }[],
  nowMs: number,
  graceMs: number = OFFLINE_MACHINE_ALERT_GRACE_MS,
): number | null {
  let earliestRemaining: number | null = null
  for (const { machine } of collectOfflineActiveBotEntries(machines, bots)) {
    const sinceMs = machineOfflineSinceMs(machine)
    if (sinceMs === null) continue
    const remaining = sinceMs + graceMs - nowMs
    if (remaining > 0 && (earliestRemaining === null || remaining < earliestRemaining)) {
      earliestRemaining = remaining
    }
  }
  return earliestRemaining
}

export function useOfflineMachinesWithActiveBots(enabled: boolean): OfflineMachineWithActiveBots[] {
  const [nowMs, setNowMs] = useState(() => Date.now())

  const machinesQuery = useQuery({
    ...machinesOptions(),
    enabled,
  })
  const machines = useMemo(
    () => machinesQuery.data?.machines ?? EMPTY_MACHINES,
    [machinesQuery.data?.machines],
  )
  const hasOfflineMachines = useMemo(
    () => machines.some((machine) => machine.status !== undefined && !isPresenceOnline(machine.status)),
    [machines],
  )
  const botsQuery = useQuery({
    ...botsOptions(),
    enabled: enabled && hasOfflineMachines,
  })
  const bots = useMemo(
    () => botsQuery.data?.bots ?? EMPTY_BOTS,
    [botsQuery.data?.bots],
  )

  const affected = useMemo(
    () => selectOfflineMachinesWithActiveBots(machines, bots, nowMs),
    [machines, bots, nowMs],
  )

  useEffect(() => {
    if (!enabled) return
    const currentNow = Date.now()
    const remaining = nextOfflineAlertDelayMs(machines, bots, currentNow)
    if (remaining === null) {
      if (
        currentNow > nowMs
        && selectOfflineMachinesWithActiveBots(machines, bots, currentNow).length !== affected.length
      ) {
        const timer = window.setTimeout(() => setNowMs(Date.now()), 0)
        return () => window.clearTimeout(timer)
      }
      return
    }
    const timer = window.setTimeout(() => {
      setNowMs(Date.now())
    }, remaining + 50)
    return () => window.clearTimeout(timer)
  }, [enabled, machines, bots, nowMs, affected.length])

  return enabled ? affected : []
}
