import { calendarDayKeyDaysAgo, DAILY_QUOTA_HISTORY_WINDOW_DAYS, dayKeyInTimeZone, providerQuotaCapability, utcDayKey } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"

function quotaHistoryDayWindow(now: Date, timeZone: string | null | undefined): Set<string> {
  let today = utcDayKey(now)
  if (timeZone) {
    try {
      today = dayKeyInTimeZone(now, timeZone)
    } catch {
      // Fall back to UTC day key when timezone string is invalid.
    }
  }
  return new Set(
    Array.from({ length: DAILY_QUOTA_HISTORY_WINDOW_DAYS }, (_, index) =>
      calendarDayKeyDaysAgo(today, DAILY_QUOTA_HISTORY_WINDOW_DAYS - 1 - index),
    ),
  )
}

export async function readCommunityMachines(db: Database, userId: string) {
  const [machines, entitlement, quotaByMachine] = await Promise.all([
    queries.communityMachine.listMachinesForUser(db, userId),
    queries.productPlan.resolveMachinesMaxForUser(db, userId),
    queries.communityMachine.listMachineBackendQuotasForUser(db, userId),
  ])
  const machineCapacity = {
    plan: entitlement.plan,
    isFounder: entitlement.isFounder,
    limit: entitlement.value,
    ownedCount: machines.length,
    onlineCount: machines.filter((machine) => machine.status === "online").length,
  }
  const nowDate = new Date()
  const now = nowDate.getTime()
  const withQuota = machines.map((machine) => {
    const stored = quotaByMachine.get(machine.id) ?? []
    const quota = machine.availableRuntimes.map((runtime) => {
      const capability = providerQuotaCapability(runtime.id)
      const runtimeState =
        machine.status === "offline"
          ? ("offline" as const)
          : runtime.status === "unhealthy"
            ? ("unhealthy" as const)
            : ("healthy" as const)
      const current =
        capability === "supported"
          ? stored.find((entry) => entry.quota.agentBackendId === runtime.id)
          : undefined
      const observation = current?.quota.observation
      const snapshot =
        !current || !observation
          ? { status: "pending" as const }
          : observation.status === "error"
            ? { status: "error" as const, code: observation.code }
            : {
                status:
                  now <= Date.parse(current.observedAt) + observation.freshForSeconds * 1_000
                    ? ("available" as const)
                    : ("stale" as const),
                observedAt: current.observedAt,
                ...(observation.planName ? { planName: observation.planName } : {}),
                limits: observation.limits,
              }
      const allowedDays =
        current?.dailyHistory && current.dailyHistory.length > 0
          ? quotaHistoryDayWindow(nowDate, current.timeZone)
          : null
      const dailyHistory =
        allowedDays && current?.dailyHistory
          ? current.dailyHistory
              .filter((item) => allowedDays.has(item.day))
              .slice()
              .sort((a, b) => a.day.localeCompare(b.day))
          : []
      return {
        scope: {
          kind: "machine_backend" as const,
          machineId: machine.id,
          agentBackendId: runtime.id,
        },
        capability,
        runtimeState,
        snapshot,
        ...(dailyHistory.length > 0 ? { dailyHistory } : {}),
      }
    })
    return { ...machine, quota }
  })
  return { machines: withQuota, machineCapacity, complete: true as const }
}

export async function readCommunityMachineList(db: Database, userId: string) {
  return {
    machines: await queries.communityMachine.listMachinesForUser(db, userId),
    complete: true as const,
  }
}

export async function readCommunityMachineObservations(db: Database, userId: string) {
  const { machines, machineCapacity } = await readCommunityMachines(db, userId)
  return {
    machineCapacity,
    quotas: machines.map(({ id, quota }) => ({ machineId: id, quota })),
  }
}

export async function readPlatformMachines(
  db: Database,
  ownerId: string,
  requesterMachineId: string,
) {
  const machines = await queries.communityMachine.listMachinesForUser(db, ownerId)
  return {
    machines: machines.map((machine) => ({
      id: machine.id,
      name: machine.displayName,
      status: machine.status,
      daemonVersion: machine.daemonVersion,
    })),
    requesterMachineId,
  }
}
