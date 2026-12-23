"use client"

import { useBots } from "@/hooks/community/use-bots"
import { useDms } from "@/hooks/community/use-dms"
import { useMachines } from "@/hooks/community/use-machines"
import { useServers } from "@/hooks/community/use-servers"
import { useWorkThreads } from "@/hooks/community/use-work-threads"

function queryActivityState(
  query: { isPending: boolean; isError: boolean; isFetching?: boolean; data?: unknown },
  hasItems: boolean,
  guardIdb = false,
) {
  const meta = query.data as { complete?: boolean; source?: string } | undefined
  const settled =
    !query.isPending
    && !query.isError
    && query.data !== undefined
    && (!guardIdb || (meta?.complete !== false && !(meta?.source === "restored_idb" && query.isFetching)))
  return { empty: settled && !hasItems, nonEmpty: settled && hasItems }
}

export function useOnboardingAccountEligibility({
  shouldInspect,
  keepMachinesEnabled,
  machinesRefetchInterval = false,
  inspectSecondaryAllowed,
  ignoreMachineId,
}: {
  shouldInspect: boolean
  keepMachinesEnabled: boolean
  machinesRefetchInterval?: number | false
  inspectSecondaryAllowed: boolean
  ignoreMachineId?: string | null
}) {
  const machinesQuery = useMachines({
    enabled: shouldInspect || keepMachinesEnabled,
    refetchInterval: machinesRefetchInterval,
  })
  const serversQuery = useServers()

  const otherMachines = ignoreMachineId
    ? machinesQuery.machines.filter((machine) => machine.id !== ignoreMachineId)
    : machinesQuery.machines
  const machines = queryActivityState(machinesQuery, otherMachines.length > 0, true)
  const servers = queryActivityState(
    serversQuery,
    serversQuery.servers.length > 0 || (serversQuery.data?.length ?? 0) > 0,
  )

  const inspectSecondary = inspectSecondaryAllowed && machines.empty && servers.empty
  const botsQuery = useBots({ enabled: inspectSecondary })
  const workThreadsQuery = useWorkThreads({ enabled: inspectSecondary })
  const dmsQuery = useDms(inspectSecondary, inspectSecondary)

  const bots = queryActivityState(botsQuery, botsQuery.bots.length > 0, true)
  const workThreads = queryActivityState(workThreadsQuery, (workThreadsQuery.data?.threads.length ?? 0) > 0)
  const dms = queryActivityState(dmsQuery, dmsQuery.dms.length > 0 || (dmsQuery.data?.ids.length ?? 0) > 0)

  return {
    machinesQuery,
    machinesSettledEmpty: machines.empty,
    serversSettledEmpty: servers.empty,
    allSettledEmpty: machines.empty && servers.empty && bots.empty && workThreads.empty && dms.empty,
    hasExistingAccountActivity:
      machines.nonEmpty || servers.nonEmpty || bots.nonEmpty || workThreads.nonEmpty || dms.nonEmpty,
  }
}
