"use client"

import { useMemo } from "react"
import { projectHomeRailAttention } from "@/lib/community/channels/forum-sidebar"
import { useDmAttentionScopes } from "./projections"

export function useHomeRailAttentionProjection(): { unread: boolean; count: number } {
  const attention = useDmAttentionScopes()
  const projected = projectHomeRailAttention(attention)
  return useMemo(
    () => ({ unread: projected.unread, count: projected.count }),
    [projected.unread, projected.count],
  )
}
