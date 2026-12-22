"use client"

import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { createElement, lazy, Suspense, useEffect, useEffectEvent, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react"
import { discoverDocumentUpdate, isChunkLoadError } from "./business-schema-lifecycle"
import { LazyFeedback, LazyRenderBoundary, type LoadControl } from "./lazy-feedback"
import type { ViewRecovery } from "./view-recovery"

const ignoreUpdates = () => () => {}

export function createPreloadableResource<T extends object>(loader: () => Promise<T>) {
  let cached: T | null = null
  let pending: Promise<T> | null = null
  let lastError: unknown = null
  const consumers = new Set<(error?: unknown) => void>()
  const listeners = new Set<() => void>()
  const read = () => cached
  const subscribe = (notify: () => void) => {
    if (!cached) listeners.add(notify)
    return () => { listeners.delete(notify) }
  }

  function start(): Promise<T> {
    if (pending) return pending
    let raw: Promise<T>
    try { raw = Promise.resolve(loader()) } catch (error) { raw = Promise.reject(error) }
    const attempt = raw.then(value => {
      if (pending === attempt) {
        cached = value
        lastError = null
        pending = null
        for (const notify of listeners) notify()
        listeners.clear()
      }
      return value
    }, (error: unknown) => {
      if (pending === attempt) {
        lastError = error
        pending = null
        if (isChunkLoadError(error)) {
          void discoverDocumentUpdate({ reloadIfClean: consumers.size > 0, force: true })
        }
        for (const fail of consumers) fail(error)
      }
      throw error
    })
    pending = attempt
    return attempt
  }

  function useResource(active: boolean, onFailure?: () => void, scope?: string, onSlow?: () => void, ssr = false) {
    const value = useSyncExternalStore(active ? subscribe : ignoreUpdates, read, ssr ? read : () => null)
    const [retryId, setRetryId] = useState(0)
    const [expired, setExpired] = useState<Promise<T> | null>(null)
    const notifySlow = useEffectEvent(() => onSlow?.())
    const [phase, setPhase] = useState<"loading" | "slow" | "failed">("loading")
    const [error, setError] = useState<unknown>(null)
    const [prevActive, setPrevActive] = useState(active)
    if (active !== prevActive) {
      setPrevActive(active)
      if (active && phase === "failed") {
        setPhase("loading")
        setError(null)
      }
    }
    const failure = useEffectEvent(() => onFailure?.())
    useEffect(() => {
      if (!active || value) return
      setPhase("loading")
      setError(null)
      const attempt = start()
      const slow = setTimeout(() => { setPhase("slow"); notifySlow() }, 3_000)
      const deadline = setTimeout(() => {
        setExpired(pending)
        fail(lastError ?? "Lazy resource load timed out after 15s")
        if (!consumers.size) pending = null
        void discoverDocumentUpdate({ reloadIfClean: true, force: true })
      }, 15_000)
      function detach() {
        clearTimeout(slow)
        clearTimeout(deadline)
        consumers.delete(fail)
      }
      function fail(caught?: unknown) {
        detach()
        setError(caught ?? lastError)
        setPhase("failed")
        failure()
      }
      consumers.add(fail)
      void attempt.catch(() => undefined)
      return () => {
        detach()
        if (!consumers.size && pending === attempt) pending = null
      }
    }, [active, value, retryId, scope])
    function retry() {
      if (expired && pending === expired) pending = null
      lastError = null
      setExpired(null)
      setError(null)
      setPhase("loading")
      setRetryId(id => id + 1)
    }
    return { value, phase, error, retry }
  }

  return {
    useResource,
    preload: () => cached ? Promise.resolve(cached) : start(),
    isLoaded: () => cached !== null,
    getLastError: () => lastError,
  }
}

export type PreloadableLazyOptions = {
  silent?: boolean
  view?: typeof ViewRecovery
  compact?: boolean
  label?: string
}

export function createPreloadableLazy<P extends object>(
  loader: () => Promise<ComponentType<P>>,
  fallback?: () => ReactNode,
  options?: PreloadableLazyOptions,
) {
  const resource = createPreloadableResource(loader)
  type Props = P & { loadControl?: LoadControl }
  function LazyComponent({ loadControl = {}, hydrationView, ...props }: Props & { hydrationView?: ComponentType<P> }) {
    const { active = true, scope, onFailure } = loadControl
    const { value: loaded, phase, error, retry } = resource.useResource(active, onFailure, scope, loadControl.onSlow, Boolean(options?.view))
    const hydrated = useHydratedClient()
    const value = !hydrated && active && !loaded ? hydrationView : loaded
    const [shown, setShown] = useState(false)
    if (value && active && !shown) setShown(true)
    if (!active && !shown) return loadControl.inactive ?? null
    if (value) {
      const content = createElement(value, props as P)
      if (options?.view) return loadControl.wrapReady ? loadControl.wrapReady(content) : content
      return <LazyRenderBoundary control={loadControl} silent={options?.silent} placeholder={options?.silent ? fallback?.() : null}>{content}</LazyRenderBoundary>
    }
    if (!active) return null
    if (options?.silent) return fallback?.() ?? null
    if (phase !== "failed") return loadControl.fallback ?? fallback?.() ?? null
    return <LazyFeedback
      control={loadControl}
      label={options?.label}
      view={options?.view}
      compact={options?.compact}
      phase="failed"
      error={error}
      retry={retry}
    />
  }
  function HydrationStatus({ control, fail }: { control?: LoadControl; fail: () => void }) {
    const hydrated = useHydratedClient()
    const [watch] = useState(!hydrated)
    resource.useResource(watch && control?.active !== false, fail, control?.scope, control?.onSlow)
    return null
  }
  function View(props: Props) {
    // Keep the lazy type above Suspense so hydration can resume the same
    // request. A rejected type belongs only to this mounted view.
    const [hydrationView] = useState(() => lazy(async () => ({ default: await resource.preload() })))
    const [failed, setFailed] = useState(false)
    const [failedScope, setFailedScope] = useState<string | undefined>(props.loadControl?.scope)
    if (failed && props.loadControl?.scope !== failedScope) {
      setFailed(false)
      setFailedScope(props.loadControl?.scope)
    }
    if (failed) return <LazyFeedback control={props.loadControl ?? {}} phase="failed" error={resource.getLastError()} view={options?.view} compact={options?.compact} retry={() => setFailed(false)} />
    return <>
      <HydrationStatus control={props.loadControl} fail={() => {
        props.loadControl?.onFailure?.()
        setFailedScope(props.loadControl?.scope)
        setFailed(true)
      }} />
      <Suspense fallback={props.loadControl?.fallback ?? fallback?.() ?? null}>
        <LazyComponent {...props} hydrationView={hydrationView} />
      </Suspense>
    </>
  }
  return { ...resource, Component: options?.view ? View : LazyComponent }
}
