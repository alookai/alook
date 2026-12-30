import { createDb, queries } from "@alook/shared/db"
import { encodeCommunityBrowserEvent, MachineAccountsResultFrameSchema, WS_EVENTS, type CommunityMachineAccounts } from "@alook/shared"
import type { CommunityMachineIdentity, WsDurableContext } from "./internal"
import { notifyUserDO } from "./presence-typing"

const COMPACT_LABEL_MAX_CHARS = 24

function truncateLabel(label: string, maxChars: number): string {
  const chars = [...label]
  return chars.length <= maxChars ? label : chars.slice(0, maxChars).join("")
}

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

function compactSnapshotStage2(event: CommunityMachineAccounts): CommunityMachineAccounts {
  return {
    ...event,
    snapshot: {
      ...event.snapshot,
      pools: event.snapshot.pools.map(({ loginFlow: _loginFlow, ...pool }) => ({
        ...pool,
        accounts: pool.accounts.map(({ email: _email, ...summary }) => ({
          ...summary,
          label: truncateLabel(summary.label, COMPACT_LABEL_MAX_CHARS),
        })),
      })),
    },
  }
}

function boundAccountsEvent(baseEvent: CommunityMachineAccounts): { event: CommunityMachineAccounts; stage: 0 | 1 | 2 | 3 } {
  if (encodeCommunityBrowserEvent(baseEvent).ok) return { event: baseEvent, stage: 0 }
  const stage1 = stripSnapshotQuotas(baseEvent)
  if (encodeCommunityBrowserEvent(stage1).ok) return { event: stage1, stage: 1 }
  const stage2 = compactSnapshotStage2(stage1)
  if (encodeCommunityBrowserEvent(stage2).ok) return { event: stage2, stage: 2 }
  // Stage 3 fallback: keep only default and active accounts per pool (guaranteed << 64 KiB).
  const stage3: CommunityMachineAccounts = {
    ...stage2,
    snapshot: {
      ...stage2.snapshot,
      pools: stage2.snapshot.pools.map((pool) => ({
        ...pool,
        accounts: pool.accounts.filter((a) => a.isDefault || a.id === pool.activeAccountId),
      })),
    },
  }
  return { event: stage3, stage: 3 }
}

const queuesByDo = new WeakMap<object, Map<string, Promise<void>>>()

function getQueuesForDo(context: WsDurableContext): Map<string, Promise<void>> {
  const scope = context.ctx?.storage ?? context.ctx ?? context
  let queues = queuesByDo.get(scope)
  if (!queues) {
    queues = new Map()
    queuesByDo.set(scope, queues)
  }
  return queues
}

export async function handleAccountsResultFrame(
  context: WsDurableContext,
  parsed: unknown,
  identity: CommunityMachineIdentity,
): Promise<boolean> {
  if (!parsed || typeof parsed !== "object" || (parsed as { type?: unknown }).type !== "accounts_result") return false
  const input = MachineAccountsResultFrameSchema.safeParse(parsed)
  if (!input.success) return true

  const queues = getQueuesForDo(context)
  const machineId = identity.machineId
  const prev = queues.get(machineId) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(async () => {
    try {
      const db = createDb(context.env.DB)
      const epoch = await queries.communityMachineSession.transitionMachineSessionEpoch(
        db,
        { type: "renew", epoch: identity },
      )
      if (epoch.type === "stale_epoch") return
      const { type: _frameType, ...payload } = input.data
      const baseEvent: CommunityMachineAccounts = {
        ...payload,
        type: WS_EVENTS.MACHINE_ACCOUNTS,
        machineId,
      }
      const bounded = boundAccountsEvent(baseEvent)
      if (bounded.stage > 0) {
        context.log.warn("machine accounts event oversized; degraded snapshot", { machineId, stage: bounded.stage })
      }
      await notifyUserDO(context, identity.userId, bounded.event)
    } catch {
      context.log.warn("machine accounts result unavailable", { machineId })
    }
  })
  const tail = run.finally(() => {
    if (queues.get(machineId) === tail) queues.delete(machineId)
  })
  queues.set(machineId, tail)
  await tail
  return true
}
