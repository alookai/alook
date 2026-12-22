import { createDb, queries } from "@alook/shared/db"
import { encodeCommunityBrowserEvent, MachineAccountsResultFrameSchema, WS_EVENTS, type CommunityMachineAccounts } from "@alook/shared"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"
import { notifyUserDO } from "./presence-typing"

function stripSnapshotQuotas(event: CommunityMachineAccounts): CommunityMachineAccounts {
  return {
    ...event,
    snapshot: {
      ...event.snapshot,
      pools: event.snapshot.pools.map((pool) => ({
        ...pool,
        accounts: pool.accounts.map(({ quota: _quota, ...summary }) => summary),
      })),
    },
  }
}

export async function handleAccountsResultFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
): Promise<boolean> {
  if (!parsed || typeof parsed !== "object" || (parsed as { type?: unknown }).type !== "accounts_result") return false
  const input = MachineAccountsResultFrameSchema.safeParse(parsed)
  if (!input.success) return true
  try {
    const db = createDb(context.env.DB)
    const epoch = await queries.communityMachineSession.transitionMachineSessionEpoch(db, { type: "renew", epoch: identity })
    if (epoch.type === "stale_epoch") return true
    const { type: _frameType, ...payload } = input.data
    const baseEvent: CommunityMachineAccounts = { ...payload, type: WS_EVENTS.MACHINE_ACCOUNTS, machineId: identity.machineId }
    const encoded = encodeCommunityBrowserEvent(baseEvent)
    if (!encoded.ok) context.log.warn("machine accounts event oversized; stripped quota details", { machineId: identity.machineId })
    await notifyUserDO(context, identity.userId, encoded.ok ? baseEvent : stripSnapshotQuotas(baseEvent))
  } catch {
    context.log.warn("machine accounts result unavailable", { machineId: identity.machineId })
  }
  return true
}
