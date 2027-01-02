"use client"

import { useState } from "react"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import type { CommunityPanelProps } from "./community-panel-sheet"

export type { CommunityPanelProps }

const LazyCommunityPanelSheet = createPreloadableLazy(
  () => import("./community-panel-sheet").then((m) => m.CommunityPanelSheet),
  undefined,
  { silent: true },
).Component

export function CommunityPanel(props: CommunityPanelProps) {
  const { kind } = props
  const [retained, setRetained] = useState(kind)
  if (kind && retained !== kind) setRetained(kind)
  const displayed = kind ?? retained
  if (!displayed) return null
  return (
    <LazyCommunityPanelSheet
      {...props}
      loadControl={{ active: true }}
      displayed={displayed}
      onClearRetained={() => setRetained(null)}
    />
  )
}
