"use client"

import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react"
import { GenUiSurfaceState } from "@alook/shared/genui-evaluator"

const MAX_SURFACE_STATES = 128

const surfaceStore = new Map<string, GenUiSurfaceState>()

function evictUnmountedLru(): void {
  if (surfaceStore.size <= MAX_SURFACE_STATES) return
  for (const [key, state] of surfaceStore) {
    if (surfaceStore.size <= MAX_SURFACE_STATES) break
    if (state.mountCount <= 0) surfaceStore.delete(key)
  }
}

export function peekOrCreateSurfaceState(surfaceKey: string): GenUiSurfaceState {
  let state = surfaceStore.get(surfaceKey)
  if (state) {
    surfaceStore.delete(surfaceKey)
    surfaceStore.set(surfaceKey, state)
  } else {
    state = new GenUiSurfaceState()
    surfaceStore.set(surfaceKey, state)
    evictUnmountedLru()
  }
  return state
}

export function acquireSurfaceState(surfaceKey: string): GenUiSurfaceState {
  const state = peekOrCreateSurfaceState(surfaceKey)
  state.mountCount += 1
  evictUnmountedLru()
  return state
}

export function releaseSurfaceState(surfaceKey: string): void {
  const state = surfaceStore.get(surfaceKey)
  if (!state) return
  state.mountCount = Math.max(0, state.mountCount - 1)
  evictUnmountedLru()
}

export function useGenUiSurfaceState(
  surfaceKey: string,
): { surfaceState: GenUiSurfaceState; revision: number } {
  const surfaceState = useMemo(() => peekOrCreateSurfaceState(surfaceKey), [surfaceKey])
  const revisionRef = useRef(0)

  useEffect(() => {
    acquireSurfaceState(surfaceKey)
    return () => { releaseSurfaceState(surfaceKey) }
  }, [surfaceKey])

  const subscribe = useCallback(
    (onStoreChange: () => void) => surfaceState.subscribe(() => {
      revisionRef.current += 1
      onStoreChange()
    }),
    [surfaceState],
  )

  return { surfaceState, revision: useSyncExternalStore(subscribe, () => revisionRef.current, () => 0) }
}
