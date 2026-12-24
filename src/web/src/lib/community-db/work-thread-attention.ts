"use client"

import type { AttentionScopeRow } from "./schema"

const EMPTY_SCOPES: readonly AttentionScopeRow[] = Object.freeze([])

const EMPTY_WORKBENCH_RAIL_BADGE = Object.freeze({
  unreadCount: 0,
  needsInputCount: 0,
  completedUnreadCount: 0,
  hasAttention: false,
})

export function useWorkThreadAttentionScopes(_enabled = true): readonly AttentionScopeRow[] {
  return EMPTY_SCOPES
}

export function useWorkbenchRailBadge(_enabled = true) {
  return EMPTY_WORKBENCH_RAIL_BADGE
}
