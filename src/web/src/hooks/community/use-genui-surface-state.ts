"use client"

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import {
  acquireSurfaceState,
  peekOrCreateSurfaceState,
  releaseSurfaceState,
  type SurfaceState,
} from "@/lib/community/genui/state"

export function useGenUiSurfaceState(surfaceKey: string): { surfaceState: SurfaceState; revision: number } {
  const surfaceState = useMemo(() => peekOrCreateSurfaceState(surfaceKey), [surfaceKey])
  const revisionRef = useRef(0)

  useEffect(() => {
    acquireSurfaceState(surfaceKey)
    return () => {
      releaseSurfaceState(surfaceKey)
    }
  }, [surfaceKey])

  const revision = useSyncExternalStore(
    (onStoreChange) => surfaceState.subscribe(() => {
      revisionRef.current += 1
      onStoreChange()
    }),
    () => revisionRef.current,
    () => 0,
  )

  return { surfaceState, revision }
}
