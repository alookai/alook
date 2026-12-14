import { queries } from "@alook/shared/db"
import type { Database } from "@alook/shared/db"

export async function readPlatformMachines(db: Database, ownerId: string, requesterMachineId: string) {
  const machines = await queries.communityMachine.listMachinesForUser(db, ownerId)
  return { machines: machines.map((machine) => ({ id: machine.id, name: machine.displayName, status: machine.status, daemonVersion: machine.daemonVersion })), requesterMachineId }
}
