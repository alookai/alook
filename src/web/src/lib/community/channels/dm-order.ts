import { compareAsciiSqliteBinary } from "@alook/shared"

export type DmOrderKey = {
  id: string
  activityAt?: string
  pinnedAt?: string | null
}

/**
 * Preserve the canonical DM-list contract from the server query:
 * pinned conversations first, then newest conversation activity first,
 * then pinned timestamp descending, then channel id ascending. Read state
 * is deliberately absent — marking a conversation read changes presentation,
 * not its position.
 */
function compareDmOrder(left: DmOrderKey, right: DmOrderKey): number {
  const leftPinned = Boolean(left.pinnedAt)
  const rightPinned = Boolean(right.pinnedAt)
  if (leftPinned !== rightPinned) return leftPinned ? -1 : 1
  const activity = (right.activityAt ?? "").localeCompare(left.activityAt ?? "")
  if (activity !== 0) return activity
  const pinned = (right.pinnedAt ?? "").localeCompare(left.pinnedAt ?? "")
  return pinned || compareAsciiSqliteBinary(left.id, right.id)
}

export function sortDmsByActivity<T extends DmOrderKey>(dms: readonly T[]): T[] {
  return [...dms].sort(compareDmOrder)
}
