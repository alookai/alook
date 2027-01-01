import { z } from "zod"

export const OWNER_SECURITY_BLOCK_RING_MAX_ITEMS = 50
export const OWNER_SECURITY_BLOCK_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS = 5 * 60 * 1000
const MAX_COUNT = 1_000_000

const CategorySchema = z.enum([
  "message", "bot_settings", "schedule", "trigger", "remote_machine", "security_sync",
])
const HintSchema = z.enum(["unexpected", "device_reapproval", "clock_or_sync"])

export const OwnerSecurityBlockEventSchema = z.strictObject({
  eventId: z.string().min(1).max(64),
  occurredAt: z.number().int().nonnegative(),
  machineId: z.string().min(1).max(128),
  machineLabel: z.string().trim().min(1).max(120),
  category: CategorySchema,
  hint: HintSchema,
  count: z.number().int().min(1).max(MAX_COUNT),
  referenceId: z.string().regex(/^blk_[A-Za-z0-9_-]{6,32}$/),
  targetLabel: z.string().trim().min(1).max(120).optional(),
  channelRef: z.string().trim().min(1).max(160).optional(),
  messageSeq: z.number().int().positive().optional(),
})
export type OwnerSecurityBlockEvent = z.infer<typeof OwnerSecurityBlockEventSchema>
export type OwnerSecurityBlockCategory = OwnerSecurityBlockEvent["category"]
export type OwnerSecurityBlockHint = OwnerSecurityBlockEvent["hint"]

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
export type CommunityOwnerSecurityBlocksSnapshot = z.infer<typeof communityOwnerSecurityBlocksSnapshotSchema>

export const communityOwnerSecurityBlockSchema = z.strictObject({
  type: z.literal("community:owner.security_block"),
  item: OwnerSecurityBlockEventSchema,
})
export type CommunityOwnerSecurityBlock = z.infer<typeof communityOwnerSecurityBlockSchema>

export const communityOwnerSecurityBlocksClearedSchema = z.strictObject({
  type: z.literal("community:owner.security_blocks_cleared"),
  clearedBefore: z.number().int().nonnegative(),
})
export type CommunityOwnerSecurityBlocksCleared = z.infer<typeof communityOwnerSecurityBlocksClearedSchema>

const REAPPROVAL_CODES = new Set([
  "OWNER_DEVICE_REVOKED", "OWNER_KEY_REVOKED", "OWNER_UNTRUSTED_SIGNER", "OWNER_KEY_UNKNOWN",
  "OWNER_KEY_ID_MISMATCH", "OWNER_SIG_REQUIRED", "OWNER_ROOT_REQUIRED", "OWNER_CERT_EXPIRED",
  "OWNER_CERT_INVALID", "OWNER_CERT_TTL_EXCEEDED", "OWNER_CERT_SCOPE_DENIED", "OWNER_CERT_SIG_INVALID",
  "OWNER_TRUST_UNPINNED", "OWNER_REBIND_UNAUTHORIZED", "E2EE_KEY_PIN_MISMATCH",
])
const CLOCK_OR_SYNC_CODES = new Set([
  "OWNER_CLOCK_SKEW", "OWNER_SIG_EXPIRED", "OWNER_SIG_REPLAYED", "OWNER_REVOCATION_STALE",
  "OWNER_REVOCATION_EXPIRED", "OWNER_REPLAY_CAPACITY_EXCEEDED", "E2EE_REPLAY", "E2EE_CLOCK_SKEW",
])

export function mapOwnerSecurityBlockHint(errorCode: string): OwnerSecurityBlockHint {
  if (REAPPROVAL_CODES.has(errorCode)) return "device_reapproval"
  return CLOCK_OR_SYNC_CODES.has(errorCode) ? "clock_or_sync" : "unexpected"
}

const coalesceKey = (i: Pick<OwnerSecurityBlockEvent, "machineId" | "category" | "hint">) =>
  `${i.machineId}\0${i.category}\0${i.hint}`
const compareDesc = (a: OwnerSecurityBlockEvent, b: OwnerSecurityBlockEvent) =>
  b.occurredAt - a.occurredAt || (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0)

export function pruneOwnerSecurityBlockRing(
  items: readonly OwnerSecurityBlockEvent[],
  opts?: { nowMs?: number; clearedBefore?: number; maxItems?: number; ttlMs?: number },
): OwnerSecurityBlockEvent[] {
  const nowMs = opts?.nowMs ?? Date.now()
  const clearedBefore = opts?.clearedBefore ?? 0
  const maxItems = Math.max(1, opts?.maxItems ?? OWNER_SECURITY_BLOCK_RING_MAX_ITEMS)
  const cutoffMs = nowMs - Math.max(0, opts?.ttlMs ?? OWNER_SECURITY_BLOCK_TTL_MS)
  const kept = items
    .filter((i) => i.occurredAt >= cutoffMs && (clearedBefore <= 0 || i.occurredAt > clearedBefore))
    .sort(compareDesc)
  if (kept.length <= maxItems) return kept
  const counts = new Map<string, number>()
  for (const i of kept) counts.set(i.machineId, (counts.get(i.machineId) ?? 0) + 1)
  while (kept.length > maxItems) {
    let maxCount = 0
    for (const c of counts.values()) if (c > maxCount) maxCount = c
    for (let idx = kept.length - 1; idx >= 0; idx -= 1) {
      const m = kept[idx]!.machineId
      if (counts.get(m) === maxCount) {
        kept.splice(idx, 1)
        counts.set(m, maxCount - 1)
        break
      }
    }
  }
  return kept
}

function mergeBlockMetadata(
  cur: OwnerSecurityBlockEvent,
  raw: OwnerSecurityBlockEvent,
): Pick<OwnerSecurityBlockEvent, "targetLabel" | "channelRef" | "messageSeq"> {
  const newer = raw.occurredAt >= cur.occurredAt
  const targetLabel = newer ? (raw.targetLabel ?? cur.targetLabel) : (cur.targetLabel ?? raw.targetLabel)
  const channelRef = newer ? (raw.channelRef ?? cur.channelRef) : (cur.channelRef ?? raw.channelRef)
  const channelChanged = newer && raw.channelRef !== undefined && raw.channelRef !== cur.channelRef
  const messageSeq = newer
    ? (raw.messageSeq ?? (channelChanged ? undefined : cur.messageSeq))
    : (cur.messageSeq ?? raw.messageSeq)
  return {
    ...(targetLabel !== undefined ? { targetLabel } : {}),
    ...(channelRef !== undefined ? { channelRef } : {}),
    ...(messageSeq !== undefined ? { messageSeq } : {}),
  }
}

function mergeEntry(
  cur: OwnerSecurityBlockEvent,
  raw: OwnerSecurityBlockEvent,
  count: number,
): OwnerSecurityBlockEvent {
  const { targetLabel: _tl, channelRef: _cr, messageSeq: _ms, ...baseCur } = cur
  return {
    ...baseCur,
    occurredAt: Math.max(cur.occurredAt, raw.occurredAt),
    machineLabel: raw.machineLabel || cur.machineLabel,
    count: Math.min(MAX_COUNT, count),
    ...mergeBlockMetadata(cur, raw),
  }
}

export function mergeOwnerSecurityBlockRing(
  existing: readonly OwnerSecurityBlockEvent[],
  incoming: OwnerSecurityBlockEvent | readonly OwnerSecurityBlockEvent[],
  opts?: { nowMs?: number; clearedBefore?: number; maxItems?: number; ttlMs?: number; coalesceWindowMs?: number },
): { items: OwnerSecurityBlockEvent[]; changed: boolean; mergedItem?: OwnerSecurityBlockEvent } {
  const nowMs = opts?.nowMs ?? Date.now()
  const clearedBefore = opts?.clearedBefore ?? 0
  const maxItems = Math.max(1, opts?.maxItems ?? OWNER_SECURITY_BLOCK_RING_MAX_ITEMS)
  const ttlMs = Math.max(0, opts?.ttlMs ?? OWNER_SECURITY_BLOCK_TTL_MS)
  const windowMs = Math.max(0, opts?.coalesceWindowMs ?? OWNER_SECURITY_BLOCK_COALESCE_WINDOW_MS)
  const cutoffMs = nowMs - ttlMs

  const base = pruneOwnerSecurityBlockRing(existing, { nowMs, clearedBefore, maxItems, ttlMs })
  const next = base.map((i) => ({ ...i }))
  let lastMerged: OwnerSecurityBlockEvent | undefined

  for (const raw of Array.isArray(incoming) ? incoming : [incoming]) {
    if (raw.occurredAt < cutoffMs || (clearedBefore > 0 && raw.occurredAt <= clearedBefore)) continue
    const byId = next.findIndex((e) => e.eventId === raw.eventId && e.machineId === raw.machineId)
    if (byId !== -1) {
      const cur = next[byId]!
      lastMerged = next[byId] = mergeEntry(cur, raw, Math.max(cur.count, raw.count))
      continue
    }
    const key = coalesceKey(raw)
    let hit = -1
    for (let i = 0; i < next.length; i += 1) {
      const e = next[i]!
      if (coalesceKey(e) === key && Math.abs(raw.occurredAt - e.occurredAt) <= windowMs) {
        if (hit === -1 || e.occurredAt > next[hit]!.occurredAt) hit = i
      }
    }
    if (hit !== -1) {
      const cur = next[hit]!
      lastMerged = next[hit] = mergeEntry(cur, raw, cur.count + raw.count)
    } else {
      const inserted: OwnerSecurityBlockEvent = { ...raw }
      next.push(inserted)
      lastMerged = inserted
    }
  }

  const finalItems = pruneOwnerSecurityBlockRing(next, { nowMs, clearedBefore, maxItems, ttlMs })
  const changed = JSON.stringify(finalItems) !== JSON.stringify(base)
  const survived = lastMerged
    ? finalItems.find((i) => i.eventId === lastMerged!.eventId && i.machineId === lastMerged!.machineId)
    : undefined
  return { items: finalItems, changed, ...(survived ? { mergedItem: survived } : {}) }
}
