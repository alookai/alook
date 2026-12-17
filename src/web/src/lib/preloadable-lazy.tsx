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
  const consumers = new Set<() => void>()
  const listeners = new Set<() => void>()
  const read = () => cached
  const subscribe = (notify: () => void) => {
    if (!cached) listeners.add(notify)
    return () => { listeners.delete(notify) }
  }

  function start(): Promise<T> {
    if (pending) return pending
    const attempt = loader().then(value => {
      if (pending === attempt) {
        cached = value
        pending = null
        for (const notify of listeners) notify()
        listeners.clear()
      }
      return value
    }, (error: unknown) => {
      if (pending === attempt) {
        pending = null
        if (consumers.size && isChunkLoadError(error)) void discoverDocumentUpdate()
        for (const fail of consumers) fail()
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
    const failure = useEffectEvent(() => onFailure?.())
    useEffect(() => {
      if (!active || value) return
      setPhase("loading")
      const attempt = start()
      const slow = setTimeout(() => { setPhase("slow"); notifySlow() }, 3_000)
      const deadline = setTimeout(() => {
        setExpired(pending)
        fail()
        if (!consumers.size) pending = null
      }, 15_000)
      function detach() {
        clearTimeout(slow)
        clearTimeout(deadline)
        consumers.delete(fail)
      }
      function fail() {
        detach()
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
      setExpired(null)
      setPhase("loading")
      setRetryId(id => id + 1)
    }
    return { value, phase, retry }
  }

  return {
    useResource,
    preload: () => cached ? Promise.resolve(cached) : start(),
    isLoaded: () => cached !== null,
  }
}

export type PreloadableLazyOptions = {
  errorFallback?: (retry: () => void) => ReactNode
  silent?: boolean
  view?: typeof ViewRecovery
  label?: string
  loadingLabel?: string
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
    const { value: loaded, phase, retry } = resource.useResource(active, onFailure, scope, loadControl.onSlow, Boolean(options?.view))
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
    if (phase === "failed" && options?.errorFallback) return options.errorFallback(retry)
    return <LazyFeedback
      control={loadControl}
      label={options?.label}
      loadingLabel={options?.loadingLabel}
      view={options?.view}
      phase={phase}
      retry={retry}
      fallback={loadControl.fallback ?? fallback?.()}
    />
  }
  function HydrationStatus({ control, fail }: { control?: LoadControl; fail: () => void }) {
    const hydrated = useHydratedClient()
    const [watch] = useState(!hydrated)
    const { phase, value } = resource.useResource(watch && control?.active !== false, fail, control?.scope, control?.onSlow)
    return watch && !value && phase === "slow" ? <span role="status">Still loading…</span> : null
  }
  function View(props: Props) {
    // Keep the lazy type above Suspense so hydration can resume the same
    // request. A rejected type belongs only to this mounted view.
    const [hydrationView] = useState(() => lazy(async () => ({ default: await resource.preload() })))
    const [failed, setFailed] = useState(false)
    if (failed) return <LazyFeedback control={props.loadControl ?? {}} phase="failed" view={options?.view} retry={() => setFailed(false)} />
    return <>
      <HydrationStatus control={props.loadControl} fail={() => {
        props.loadControl?.onFailure?.()
        setFailed(true)
      }} />
      <Suspense fallback={props.loadControl?.fallback ?? fallback?.() ?? null}>
        <LazyComponent {...props} hydrationView={hydrationView} />
      </Suspense>
    </>
  }
  return { ...resource, Component: options?.view ? View : LazyComponent }
}
