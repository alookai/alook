"use client"

import { createElement, useEffect, useState, type ComponentType, type ReactNode } from "react"

/**
 * Code-splits a client component via dynamic `import()` without triggering
 * React 19's 300ms Suspense fallback reveal throttle, and renders synchronously
 * on the first frame whenever `preload()` has already resolved.
 */
export function createPreloadableLazy<P extends object>(
  loader: () => Promise<ComponentType<P>>,
  fallback?: () => ReactNode,
): {
  Component: ComponentType<P>
  preload: () => Promise<ComponentType<P>>
  isLoaded: () => boolean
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

  function LazyComponent(props: P) {
    const [loaded, setLoaded] = useState<{ Component: ComponentType<P> } | null>(
      () => (cached ? { Component: cached } : null),
    )

    useEffect(() => {
      if (loaded) return
      let cancelled = false
      void preload()
        .then((Component) => {
          if (!cancelled) setLoaded({ Component })
        })
        .catch(() => {})
      return () => {
        cancelled = true
      }
    }, [loaded])

    if (!loaded) {
      return fallback ? fallback() : null
    }
    return createElement(loaded.Component, props)
  }

  return {
    Component: LazyComponent,
    preload,
    isLoaded: () => cached !== null,
  }
}
