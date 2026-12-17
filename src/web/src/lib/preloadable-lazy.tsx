"use client"

import { createElement, useCallback, useEffect, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react"

export type PreloadableLazyOptions = {
  errorFallback?: (retry: () => void) => ReactNode
}

/**
 * Code-splits a client component via dynamic `import()` without triggering
 * React 19's 300ms Suspense fallback reveal throttle, and renders synchronously
 * on the first frame whenever `preload()` has already resolved.
 */
export function createPreloadableLazy<P extends object>(
  loader: () => Promise<ComponentType<P>>,
  fallback?: () => ReactNode,
  options?: PreloadableLazyOptions,
): {
  Component: ComponentType<P>
  preload: () => Promise<ComponentType<P>>
  isLoaded: () => boolean
  useLoad: (enabled: boolean, onLoadError?: (error: unknown) => void) => ComponentType<P> | null
} {
  let cached: ComponentType<P> | null = null
  let pending: Promise<ComponentType<P>> | null = null
  const listeners = new Set<() => void>()
  const read = () => cached
  const subscribe = (notify: () => void) => {
    if (!cached) listeners.add(notify)
    return () => { listeners.delete(notify) }
  }

  const preload = (): Promise<ComponentType<P>> => {
    if (cached) return Promise.resolve(cached)
    if (!pending) {
      pending = loader().then(
        (Component) => {
          cached = Component
          pending = null
          for (const notify of listeners) notify()
          listeners.clear()
          return Component
        },
        (error) => {
          pending = null
          throw error
        },
      )
    }
    return pending
  }

  function useLoad(
    enabled: boolean,
    onLoadError?: (error: unknown) => void,
    retryNonce = 0,
  ): ComponentType<P> | null {
    const loaded = useSyncExternalStore(subscribe, read, read)

    useEffect(() => {
      if (!enabled || loaded) return
      let cancelled = false
      void preload().catch((error: unknown) => {
        if (!cancelled) onLoadError?.(error)
      })
      return () => {
        cancelled = true
      }
    }, [enabled, loaded, onLoadError, retryNonce])

    return loaded
  }

  function LazyComponent(props: P) {
    const [failed, setFailed] = useState(false)
    const [retryNonce, setRetryNonce] = useState(0)
    const handleError = useCallback(() => setFailed(true), [])
    const resolved = useLoad(true, handleError, retryNonce)
    if (resolved) {
      return createElement(resolved, props)
    }
    if (failed && options?.errorFallback) {
      return options.errorFallback(() => {
        setFailed(false)
        setRetryNonce((nonce) => nonce + 1)
      })
    }
    return fallback ? fallback() : null
  }

  return {
    Component: LazyComponent,
    preload,
    isLoaded: () => cached !== null,
    useLoad,
  }
}
