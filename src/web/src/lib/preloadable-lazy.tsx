"use client"

import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { createElement, lazy, Suspense, useEffect, useEffectEvent, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react"
import { discoverDocumentUpdate, isChunkLoadError } from "./business-schema-lifecycle"
import { LazyFeedback, LazyRenderBoundary, type LoadControl } from "./lazy-feedback"
import type { ViewRecovery } from "./view-recovery"

const ignoreUpdates = () => () => {}

type ResourceFailure = {
  error: unknown
  elapsedMs: number
  recoveryAttempt: number
}

export function createPreloadableResource<T extends object>(loader: () => Promise<T>, label?: string) {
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
    lastError = null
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

  function useResource(
    active: boolean,
    onFailure?: (detail: ResourceFailure) => void,
    scope?: string,
    onSlow?: () => void,
    ssr = false,
    attemptOffset = 0,
  ) {
    const value = useSyncExternalStore(active ? subscribe : ignoreUpdates, read, ssr ? read : () => null)
    const [retryId, setRetryId] = useState(0)
    const [expired, setExpired] = useState<Promise<T> | null>(null)
    const notifySlow = useEffectEvent(() => onSlow?.())
    const [phase, setPhase] = useState<"loading" | "slow" | "failed">("loading")
    const [failureDetail, setFailureDetail] = useState<ResourceFailure | null>(null)
    const [prevActive, setPrevActive] = useState(active)
    if (active !== prevActive) {
      setPrevActive(active)
      if (active && phase === "failed") {
        setPhase("loading")
        setFailureDetail(null)
      }
    }
    const failure = useEffectEvent((detail: ResourceFailure) => onFailure?.(detail))
    useEffect(() => {
      if (!active || value) return
      setPhase("loading")
      setFailureDetail(null)
      const startedAt = Date.now()
      const currentAttempt = retryId + attemptOffset
      const attempt = start()
      const slow = setTimeout(() => { setPhase("slow"); notifySlow() }, 3_000)
      const deadline = setTimeout(() => {
        setExpired(pending)
        const timeoutMessage = label
          ? `Lazy resource load (${label}) timed out after 15s`
          : "Lazy resource load timed out after 15s"
        fail(lastError ?? timeoutMessage)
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
        const detail: ResourceFailure = {
          error: caught ?? lastError,
          elapsedMs: Math.max(0, Math.round(Date.now() - startedAt)),
          recoveryAttempt: currentAttempt,
        }
        setFailureDetail(detail)
        setPhase("failed")
        failure(detail)
      }
      consumers.add(fail)
      void attempt.catch(() => undefined)
      return () => {
        detach()
        if (!consumers.size && pending === attempt) pending = null
      }
    }, [active, value, retryId, scope, attemptOffset])
    function retry() {
      if (expired && pending === expired) pending = null
      lastError = null
      setExpired(null)
      setFailureDetail(null)
      setPhase("loading")
      setRetryId(id => id + 1)
    }
    return {
      value,
      phase,
      error: failureDetail?.error ?? null,
      elapsedMs: failureDetail?.elapsedMs,
      recoveryAttempt: failureDetail?.recoveryAttempt,
      retry,
    }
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
  stage?: string
  displayLabel?: () => string
}

export function createPreloadableLazy<P extends object>(
  loader: () => Promise<ComponentType<P>>,
  fallback?: () => ReactNode,
  options?: PreloadableLazyOptions,
) {
  const resource = createPreloadableResource(loader, options?.stage)
  type Props = P & { loadControl?: LoadControl }
  function LazyComponent({
    loadControl = {},
    hydrationView,
    attemptOffset = 0,
    ...props
  }: Props & { hydrationView?: ComponentType<P>; attemptOffset?: number }) {
    const { active = true, scope, onFailure } = loadControl
    const { value: loaded, phase, error, elapsedMs, recoveryAttempt, retry } = resource.useResource(
      active,
      onFailure,
      scope,
      loadControl.onSlow,
      Boolean(options?.view),
      attemptOffset,
    )
    const hydrated = useHydratedClient()
    const value = !hydrated && active && !loaded ? hydrationView : loaded
    const [shown, setShown] = useState(false)
    if (value && active && !shown) setShown(true)
    if (!active && !shown) return loadControl.inactive ?? null
    if (value) {
      const content = createElement(value, props as P)
      if (options?.view) return loadControl.wrapReady ? loadControl.wrapReady(content) : content
      return (
        <LazyRenderBoundary
          control={loadControl}
          stage={options?.stage}
          displayLabel={options?.displayLabel}
          silent={options?.silent}
          placeholder={options?.silent ? fallback?.() : null}
        >
          {content}
        </LazyRenderBoundary>
      )
    }
    if (!active) return null
    if (options?.silent) return fallback?.() ?? null
    if (phase !== "failed") return loadControl.fallback ?? fallback?.() ?? null
    return <LazyFeedback
      control={loadControl}
      stage={options?.stage}
      displayLabel={options?.displayLabel}
      view={options?.view}
      compact={options?.compact}
      phase="failed"
      error={error}
      elapsedMs={elapsedMs}
      recoveryAttempt={recoveryAttempt}
      retry={retry}
    />
  }
  function HydrationStatus({
    control,
    fail,
    attemptOffset = 0,
  }: {
    control?: LoadControl
    fail: (detail: ResourceFailure) => void
    attemptOffset?: number
  }) {
    const hydrated = useHydratedClient()
    const [watch] = useState(!hydrated)
    resource.useResource(watch && control?.active !== false, fail, control?.scope, control?.onSlow, false, attemptOffset)
    return null
  }
  function View(props: Props) {
    // Keep the lazy type above Suspense so hydration can resume the same
    // request. A rejected type belongs only to this mounted view.
    const [hydrationView] = useState(() => lazy(async () => ({ default: await resource.preload() })))
    const [failed, setFailed] = useState<ResourceFailure | null>(null)
    const [failedScope, setFailedScope] = useState<string | undefined>(props.loadControl?.scope)
    const [viewAttempt, setViewAttempt] = useState(0)
    if (failed && props.loadControl?.scope !== failedScope) {
      setFailed(null)
      setFailedScope(props.loadControl?.scope)
      setViewAttempt(0)
    }
    if (failed) {
      return (
        <LazyFeedback
          control={props.loadControl ?? {}}
          stage={options?.stage}
          displayLabel={options?.displayLabel}
          phase="failed"
          error={failed.error}
          elapsedMs={failed.elapsedMs}
          recoveryAttempt={failed.recoveryAttempt}
          view={options?.view}
          compact={options?.compact}
          retry={() => {
            setViewAttempt(count => count + 1)
            setFailed(null)
          }}
        />
      )
    }
    return <>
      <HydrationStatus
        control={props.loadControl}
        attemptOffset={viewAttempt}
        fail={(detail) => {
          props.loadControl?.onFailure?.()
          setFailedScope(props.loadControl?.scope)
          setFailed(detail)
        }}
      />
      <Suspense fallback={props.loadControl?.fallback ?? fallback?.() ?? null}>
        <LazyComponent {...props} hydrationView={hydrationView} attemptOffset={viewAttempt} />
      </Suspense>
    </>
  }
  return { ...resource, Component: options?.view ? View : LazyComponent }
}
