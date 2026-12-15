"use client"

import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"

export type PendingSkeletonHostContextValue = {
  suppressSkeleton: boolean
  claimSkeleton: () => () => void
}

export const PendingSkeletonHostContext =
  createContext<PendingSkeletonHostContextValue | null>(null)

export function useSuppressHydratedSkeleton(): boolean {
  return useContext(PendingSkeletonHostContext)?.suppressSkeleton ?? false
}

export function useReportSkeletonVisibility(visible: boolean): void {
  const host = useContext(PendingSkeletonHostContext)
  useLayoutEffect(() => {
    if (!host || !visible) return
    return host.claimSkeleton()
  }, [host, visible])
}

export function usePendingSkeletonHost(scopeKey: string, hydrated: boolean, contentReady = false) {
  const [state, setState] = useState(() => ({
    scopeKey,
    hydrated,
    startedPending: !hydrated,
    settled: hydrated && contentReady,
    checkEpoch: 0,
  }))
  const claimsByScopeRef = useRef<Map<string, number>>(new Map())

  let current = state
  if (state.scopeKey !== scopeKey) {
    current = {
      scopeKey,
      hydrated,
      startedPending: !hydrated,
      settled: hydrated && contentReady,
      checkEpoch: 0,
    }
    setState(current)
  } else if (state.hydrated !== hydrated) {
    current = !hydrated
      ? {
          scopeKey,
          hydrated: false,
          startedPending: true,
          settled: false,
          checkEpoch: 0,
        }
      : {
          ...state,
          hydrated: true,
          settled: state.settled || contentReady,
        }
    setState(current)
  } else if (hydrated && contentReady && !state.settled) {
    current = {
      ...state,
      settled: true,
    }
    setState(current)
  }

  const settleNow = useCallback((expectedScopeKey: string) => {
    setState((prev) =>
      prev.scopeKey === expectedScopeKey && prev.hydrated && !prev.settled
        ? { ...prev, settled: true }
        : prev,
    )
  }, [])

  const scheduleSettlementCheck = useCallback((expectedScopeKey: string) => {
    setState((prev) =>
      prev.scopeKey === expectedScopeKey && prev.hydrated && !prev.settled
        ? { ...prev, checkEpoch: prev.checkEpoch + 1 }
        : prev,
    )
  }, [])

  const settleIfUnclaimed = useCallback((expectedScopeKey: string) => {
    if ((claimsByScopeRef.current.get(expectedScopeKey) ?? 0) > 0) return
    scheduleSettlementCheck(expectedScopeKey)
  }, [scheduleSettlementCheck])

  const claimSkeleton = useCallback(() => {
    const claimedScopeKey = scopeKey
    const map = claimsByScopeRef.current
    map.set(claimedScopeKey, (map.get(claimedScopeKey) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const remaining = (map.get(claimedScopeKey) ?? 1) - 1
      if (remaining <= 0) {
        map.delete(claimedScopeKey)
        scheduleSettlementCheck(claimedScopeKey)
      } else {
        map.set(claimedScopeKey, remaining)
      }
    }
  }, [scopeKey, scheduleSettlementCheck])

  const showPendingShell = !hydrated || (current.startedPending && !current.settled)
  const hideHydratedContent = hydrated && current.startedPending && !current.settled

  useLayoutEffect(() => {
    if (!hideHydratedContent || current.checkEpoch === 0) return
    if ((claimsByScopeRef.current.get(scopeKey) ?? 0) > 0) return
    settleNow(scopeKey)
  }, [current.checkEpoch, hideHydratedContent, scopeKey, settleNow])

  const hostValue = useMemo<PendingSkeletonHostContextValue | null>(
    () => (hideHydratedContent ? { suppressSkeleton: true, claimSkeleton } : null),
    [claimSkeleton, hideHydratedContent],
  )

  return {
    showPendingShell,
    hideHydratedContent,
    hostValue,
    settleIfUnclaimed,
    settleNow,
  }
}

export function usePendingSkeletonSettlement(
  scopeKey: string,
  active: boolean,
  settleIfUnclaimed: (expectedScopeKey: string) => void,
): void {
  useLayoutEffect(() => {
    if (!active) return
    settleIfUnclaimed(scopeKey)
  }, [active, scopeKey, settleIfUnclaimed])
}
