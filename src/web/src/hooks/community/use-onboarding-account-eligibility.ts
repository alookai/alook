"use client"

import { useBots } from "@/hooks/community/use-bots"
import { useDms } from "@/hooks/community/use-dms"
import { useMachines } from "@/hooks/community/use-machines"
import { useServers } from "@/hooks/community/use-servers"
import { useWorkThreads } from "@/hooks/community/use-work-threads"

export function useOnboardingAccountEligibility({
  shouldInspect,
  keepMachinesEnabled,
  machinesRefetchInterval = false,
  inspectSecondaryAllowed,
}: {
  shouldInspect: boolean
  keepMachinesEnabled: boolean
  machinesRefetchInterval?: number | false
  inspectSecondaryAllowed: boolean
}) {
  const machinesQuery = useMachines({
    enabled: shouldInspect || keepMachinesEnabled,
    refetchInterval: machinesRefetchInterval,
  })
  const serversQuery = useServers()

  const machinesSettled =
    !machinesQuery.isPending
    && !machinesQuery.isError
    && machinesQuery.data !== undefined
    && machinesQuery.data.complete !== false
    && !(machinesQuery.data.source === "restored_idb" && machinesQuery.isFetching)
  const machinesSettledEmpty = machinesSettled && machinesQuery.machines.length === 0
  const machinesSettledNonEmpty = machinesSettled && machinesQuery.machines.length > 0

  const serversSettled =
    !serversQuery.isPending
    && !serversQuery.isError
    && serversQuery.data !== undefined
  const serversSettledEmpty =
    serversSettled
    && serversQuery.servers.length === 0
    && serversQuery.data.length === 0
  const serversSettledNonEmpty =
    serversSettled
    && (serversQuery.servers.length > 0 || serversQuery.data.length > 0)

  const inspectSecondary =
    inspectSecondaryAllowed && machinesSettledEmpty && serversSettledEmpty
  const botsQuery = useBots({ enabled: inspectSecondary })
  const workThreadsQuery = useWorkThreads({ enabled: inspectSecondary })
  const dmsQuery = useDms(inspectSecondary, inspectSecondary)

  const botsData = botsQuery.data as (typeof botsQuery.data & { complete?: boolean }) | undefined
  const botsSettled =
    !botsQuery.isPending
    && !botsQuery.isError
    && botsData !== undefined
    && botsData.complete !== false
    && !(botsData.source === "restored_idb" && botsQuery.isFetching)
  const botsSettledEmpty = botsSettled && botsQuery.bots.length === 0
  const botsSettledNonEmpty = botsSettled && botsQuery.bots.length > 0

  const workThreadsSettled =
    !workThreadsQuery.isPending
    && !workThreadsQuery.isError
    && workThreadsQuery.data !== undefined
  const workThreadsSettledEmpty = workThreadsSettled && workThreadsQuery.data.threads.length === 0
  const workThreadsSettledNonEmpty = workThreadsSettled && workThreadsQuery.data.threads.length > 0

  const dmsSettled =
    !dmsQuery.isPending
    && !dmsQuery.isError
    && dmsQuery.data !== undefined
  const dmsSettledEmpty =
    dmsSettled
    && dmsQuery.dms.length === 0
    && dmsQuery.data.ids.length === 0
  const dmsSettledNonEmpty =
    dmsSettled
    && (dmsQuery.dms.length > 0 || dmsQuery.data.ids.length > 0)

  return {
    machinesQuery,
    machinesSettledEmpty,
    serversSettledEmpty,
    allSettledEmpty:
      machinesSettledEmpty
      && serversSettledEmpty
      && botsSettledEmpty
      && workThreadsSettledEmpty
      && dmsSettledEmpty,
    hasExistingAccountActivity:
      machinesSettledNonEmpty
      || serversSettledNonEmpty
      || botsSettledNonEmpty
      || workThreadsSettledNonEmpty
      || dmsSettledNonEmpty,
  }
}
