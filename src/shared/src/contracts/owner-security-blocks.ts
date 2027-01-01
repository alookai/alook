import { z } from "zod"

export const OWNER_SECURITY_BLOCK_RING_MAX_ITEMS = 50
export const OWNER_SECURITY_BLOCK_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS = 5 * 60 * 1000
export const OWNER_SECURITY_BLOCK_MAX_COUNT = 1_000_000
export const OWNER_SECURITY_BLOCK_MAX_FUTURE_SKEW_MS = 60_000

export const OWNER_SECURITY_BLOCK_CATEGORIES = [
  "message",
  "bot_settings",
  "schedule",
  "trigger",
  "remote_machine",
  "security_sync",
] as const
export const OwnerSecurityBlockCategorySchema = z.enum(OWNER_SECURITY_BLOCK_CATEGORIES)
export type OwnerSecurityBlockCategory = z.infer<typeof OwnerSecurityBlockCategorySchema>

export const OWNER_SECURITY_BLOCK_HINTS = [
  "unexpected",
  "device_reapproval",
  "clock_or_sync",
] as const
export const OwnerSecurityBlockHintSchema = z.enum(OWNER_SECURITY_BLOCK_HINTS)
export type OwnerSecurityBlockHint = z.infer<typeof OwnerSecurityBlockHintSchema>

export const OWNER_SECURITY_BLOCK_REF_RE = /^blk_[A-Za-z0-9_-]{6,32}$/

export const OwnerSecurityBlockEventSchema = z.strictObject({
  eventId: z.string().min(1).max(64),
  occurredAt: z.number().int().nonnegative(),
  machineId: z.string().min(1).max(128),
  machineLabel: z.string().trim().min(1).max(120),
  category: OwnerSecurityBlockCategorySchema,
  hint: OwnerSecurityBlockHintSchema,
  count: z.number().int().min(1).max(OWNER_SECURITY_BLOCK_MAX_COUNT),
  referenceId: z.string().regex(OWNER_SECURITY_BLOCK_REF_RE),
  targetLabel: z.string().trim().min(1).max(120).optional(),
  channelRef: z.string().trim().min(1).max(160).optional(),
  messageSeq: z.number().int().positive().optional(),
})
export type OwnerSecurityBlockEvent = z.infer<typeof OwnerSecurityBlockEventSchema>

export const OwnerSecurityBlockRingStateSchema = z.strictObject({
  items: z.array(OwnerSecurityBlockEventSchema).max(OWNER_SECURITY_BLOCK_RING_MAX_ITEMS),
  clearedBefore: z.number().int().nonnegative(),
})
export type OwnerSecurityBlockRingState = z.infer<typeof OwnerSecurityBlockRingStateSchema>

export const OwnerSecurityBlockFrameSchema = z.strictObject({
  type: z.literal("owner:security_block"),
  item: OwnerSecurityBlockEventSchema,
})
export type OwnerSecurityBlockFrame = z.infer<typeof OwnerSecurityBlockFrameSchema>

export const communityOwnerSecurityBlocksSnapshotSchema = z.strictObject({
  type: z.literal("community:owner.security_blocks_snapshot"),
  items: z.array(OwnerSecurityBlockEventSchema).max(OWNER_SECURITY_BLOCK_RING_MAX_ITEMS),
  clearedBefore: z.number().int().nonnegative().optional(),
})

export const communityOwnerSecurityBlockSchema = z.strictObject({
  type: z.literal("community:owner.security_block"),
  item: OwnerSecurityBlockEventSchema,
})

export const communityOwnerSecurityBlocksClearedSchema = z.strictObject({
  type: z.literal("community:owner.security_blocks_cleared"),
  clearedBefore: z.number().int().nonnegative(),
})

const DEVICE_REAPPROVAL_CODES = new Set<string>([
  "OWNER_DEVICE_REVOKED",
  "OWNER_KEY_REVOKED",
  "OWNER_UNTRUSTED_SIGNER",
  "OWNER_KEY_UNKNOWN",
  "OWNER_KEY_ID_MISMATCH",
  "OWNER_SIG_REQUIRED",
  "OWNER_ROOT_REQUIRED",
  "OWNER_CERT_EXPIRED",
  "OWNER_CERT_INVALID",
  "OWNER_CERT_TTL_EXCEEDED",
  "OWNER_CERT_SCOPE_DENIED",
  "OWNER_CERT_SIG_INVALID",
  "OWNER_TRUST_UNPINNED",
  "OWNER_REBIND_UNAUTHORIZED",
  "E2EE_KEY_PIN_MISMATCH",
])

const CLOCK_OR_SYNC_CODES = new Set<string>([
  "OWNER_CLOCK_SKEW",
  "OWNER_SIG_EXPIRED",
  "OWNER_SIG_REPLAYED",
  "OWNER_REVOCATION_STALE",
  "OWNER_REVOCATION_EXPIRED",
  "OWNER_REPLAY_CAPACITY_EXCEEDED",
  "E2EE_REPLAY",
  "E2EE_CLOCK_SKEW",
])

export function mapOwnerSecurityBlockHint(errorCode: string): OwnerSecurityBlockHint {
  if (DEVICE_REAPPROVAL_CODES.has(errorCode)) return "device_reapproval"
  if (CLOCK_OR_SYNC_CODES.has(errorCode)) return "clock_or_sync"
  return "unexpected"
}

export function ownerSecurityBlockCoalesceKey(
  item: Pick<
    OwnerSecurityBlockEvent,
    "machineId" | "category" | "hint" | "channelRef" | "messageSeq" | "targetLabel"
  >,
): string {
  return [
    item.machineId,
    item.category,
    item.hint,
    item.channelRef ?? "",
    item.messageSeq !== undefined ? String(item.messageSeq) : "",
    item.targetLabel ?? "",
  ].join("\u0000")
}

function compareBlockEventsDesc(a: OwnerSecurityBlockEvent, b: OwnerSecurityBlockEvent): number {
  if (b.occurredAt !== a.occurredAt) return b.occurredAt - a.occurredAt
  if (a.eventId < b.eventId) return -1
  if (a.eventId > b.eventId) return 1
  return 0
}

function areBlockEventsEqual(a: OwnerSecurityBlockEvent, b: OwnerSecurityBlockEvent): boolean {
  return a.eventId === b.eventId
    && a.occurredAt === b.occurredAt
    && a.machineId === b.machineId
    && a.machineLabel === b.machineLabel
    && a.category === b.category
    && a.hint === b.hint
    && a.count === b.count
    && a.referenceId === b.referenceId
    && a.targetLabel === b.targetLabel
    && a.channelRef === b.channelRef
    && a.messageSeq === b.messageSeq
}

export interface OwnerSecurityBlockRingOptions {
  nowMs?: number
  clearedBefore?: number
  maxItems?: number
  ttlMs?: number
  coalesceWindowMs?: number
}

export function pruneOwnerSecurityBlockRing(
  items: readonly OwnerSecurityBlockEvent[],
  opts?: Pick<OwnerSecurityBlockRingOptions, "nowMs" | "clearedBefore" | "maxItems" | "ttlMs">,
): OwnerSecurityBlockEvent[] {
  const nowMs = opts?.nowMs ?? Date.now()
  const clearedBefore = opts?.clearedBefore ?? 0
  const maxItems = Math.max(1, opts?.maxItems ?? OWNER_SECURITY_BLOCK_RING_MAX_ITEMS)
  const ttlMs = Math.max(0, opts?.ttlMs ?? OWNER_SECURITY_BLOCK_TTL_MS)
  const cutoffMs = nowMs - ttlMs

  const kept: OwnerSecurityBlockEvent[] = []
  for (const item of items) {
    if (item.occurredAt < cutoffMs) continue
    if (clearedBefore > 0 && item.occurredAt <= clearedBefore) continue
    kept.push(item)
  }
  kept.sort(compareBlockEventsDesc)
  return kept.length > maxItems ? kept.slice(0, maxItems) : kept
}

export function mergeOwnerSecurityBlockRing(
  existing: readonly OwnerSecurityBlockEvent[],
  incoming: OwnerSecurityBlockEvent | readonly OwnerSecurityBlockEvent[],
  opts?: OwnerSecurityBlockRingOptions,
): { items: OwnerSecurityBlockEvent[]; changed: boolean; mergedItem?: OwnerSecurityBlockEvent } {
  const nowMs = opts?.nowMs ?? Date.now()
  const clearedBefore = opts?.clearedBefore ?? 0
  const maxItems = Math.max(1, opts?.maxItems ?? OWNER_SECURITY_BLOCK_RING_MAX_ITEMS)
  const ttlMs = Math.max(0, opts?.ttlMs ?? OWNER_SECURITY_BLOCK_TTL_MS)
  const coalesceWindowMs = Math.max(0, opts?.coalesceWindowMs ?? OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS)
  const cutoffMs = nowMs - ttlMs

  const base = pruneOwnerSecurityBlockRing(existing, { nowMs, clearedBefore, maxItems, ttlMs })
  const next = base.map((item) => ({ ...item }))
  const batch = Array.isArray(incoming) ? incoming : [incoming]
  let mergedItem: OwnerSecurityBlockEvent | undefined

  for (const rawItem of batch) {
    if (rawItem.occurredAt < cutoffMs) continue
    if (clearedBefore > 0 && rawItem.occurredAt <= clearedBefore) continue

    const exactIdx = next.findIndex((entry) => entry.eventId === rawItem.eventId)
    if (exactIdx !== -1) {
      const current = next[exactIdx]!
      const updated: OwnerSecurityBlockEvent = {
        ...current,
        occurredAt: Math.max(current.occurredAt, rawItem.occurredAt),
        machineLabel: rawItem.machineLabel || current.machineLabel,
        count: Math.min(OWNER_SECURITY_BLOCK_MAX_COUNT, Math.max(current.count, rawItem.count)),
        ...(current.targetLabel !== undefined
          ? { targetLabel: current.targetLabel }
          : rawItem.targetLabel !== undefined
            ? { targetLabel: rawItem.targetLabel }
            : {}),
        ...(current.channelRef !== undefined
          ? { channelRef: current.channelRef }
          : rawItem.channelRef !== undefined
            ? { channelRef: rawItem.channelRef }
            : {}),
        ...(current.messageSeq !== undefined
          ? { messageSeq: current.messageSeq }
          : rawItem.messageSeq !== undefined
            ? { messageSeq: rawItem.messageSeq }
            : {}),
      }
      next[exactIdx] = updated
      mergedItem = updated
      continue
    }

    const incomingKey = ownerSecurityBlockCoalesceKey(rawItem)
    let matchIdx = -1
    for (let i = 0; i < next.length; i += 1) {
      const entry = next[i]!
      if (ownerSecurityBlockCoalesceKey(entry) !== incomingKey) continue
      if (Math.abs(rawItem.occurredAt - entry.occurredAt) > coalesceWindowMs) continue
      if (matchIdx === -1 || entry.occurredAt > next[matchIdx]!.occurredAt) {
        matchIdx = i
      }
    }

    if (matchIdx !== -1) {
      const current = next[matchIdx]!
      const updated: OwnerSecurityBlockEvent = {
        ...current,
        occurredAt: Math.max(current.occurredAt, rawItem.occurredAt),
        machineLabel: rawItem.machineLabel || current.machineLabel,
        count: Math.min(OWNER_SECURITY_BLOCK_MAX_COUNT, current.count + rawItem.count),
      }
      next[matchIdx] = updated
      mergedItem = updated
      continue
    }

    const inserted: OwnerSecurityBlockEvent = { ...rawItem }
    next.push(inserted)
    mergedItem = inserted
  }

  const finalItems = pruneOwnerSecurityBlockRing(next, { nowMs, clearedBefore, maxItems, ttlMs })
  const changed = finalItems.length !== base.length
    || finalItems.some((item, idx) => !areBlockEventsEqual(item, base[idx]!))
  const survived = mergedItem
    ? finalItems.find((item) => item.eventId === mergedItem!.eventId)
    : undefined

  return {
    items: finalItems,
    changed,
    ...(survived ? { mergedItem: survived } : {}),
  }
}
