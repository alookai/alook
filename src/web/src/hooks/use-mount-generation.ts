import { useCallback, useEffect, useRef } from "react"
import { useLatestRef } from "@/hooks/use-latest-ref"

export function useMountGeneration(scopeKey: string, onScopeChange?: () => void) {
  const mountedRef = useRef(true)
  const genRef = useRef(0)
  const onScopeChangeRef = useLatestRef(onScopeChange)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      genRef.current += 1
    }
  }, [])

  useEffect(() => {
    genRef.current += 1
    onScopeChangeRef.current?.()
  }, [onScopeChangeRef, scopeKey])

  return useCallback(() => {
    const gen = ++genRef.current
    return () => !mountedRef.current || genRef.current !== gen
  }, [])
}
