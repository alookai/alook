"use client"

import { createElement, useEffect, useState, type ComponentType, type ReactNode } from "react"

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

  const preload = (): Promise<ComponentType<P>> => {
    if (cached) return Promise.resolve(cached)
    if (!pending) {
      pending = loader().then(
        (Component) => {
          cached = Component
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
  ): ComponentType<P> | null {
    const [loaded, setLoaded] = useState<{ Component: ComponentType<P> } | null>(
      () => (cached ? { Component: cached } : null),
    )

    useEffect(() => {
      if (!enabled || loaded || cached) return
      let cancelled = false
      void preload()
        .then((Component) => {
          if (!cancelled) setLoaded({ Component })
        })
        .catch((error: unknown) => {
          if (!cancelled) onLoadError?.(error)
        })
      return () => {
        cancelled = true
      }
    }, [enabled, loaded, onLoadError])

    return loaded?.Component ?? cached
  }

  function LazyComponent(props: P) {
    const [loaded, setLoaded] = useState<{ Component: ComponentType<P> } | null>(
      () => (cached ? { Component: cached } : null),
    )
    const [failed, setFailed] = useState(false)
    const [retryNonce, setRetryNonce] = useState(0)

    useEffect(() => {
      if (loaded || cached) return
      let cancelled = false
      void preload()
        .then((Component) => {
          if (!cancelled) {
            setFailed(false)
            setLoaded({ Component })
          }
        })
        .catch(() => {
          if (!cancelled) setFailed(true)
        })
      return () => {
        cancelled = true
      }
    }, [loaded, retryNonce])

    const resolved = loaded?.Component ?? cached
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
