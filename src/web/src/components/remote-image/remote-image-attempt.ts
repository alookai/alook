"use client"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  type RefCallback,
  type SyntheticEvent,
} from "react"
import { useCreateStore, useSelector } from "@tanstack/react-store"
import { retainBlobUrl } from "@/lib/community/media/blob-url-lease"

export type RemoteImageStatus = "pending" | "ready" | "error"

export interface MediaCacheAdapter {
  canCacheUrl: (rawUrl: string) => boolean
  peekObjectUrl: (rawUrl: string) => string | null
  readCachedObjectUrl: (rawUrl: string) => Promise<string | null>
  warmCache: (rawUrl: string) => void
}

export const MediaCacheAdapterContext = createContext<MediaCacheAdapter | null>(null)

let activeMediaCacheAdapter: MediaCacheAdapter | null = null

export function registerMediaCacheAdapter(adapter: MediaCacheAdapter): () => void {
  activeMediaCacheAdapter = adapter
  return () => {
    if (activeMediaCacheAdapter === adapter) activeMediaCacheAdapter = null
  }
}

export function getMediaCacheAdapter(): MediaCacheAdapter | null {
  return activeMediaCacheAdapter
}

function resolveSyncSource(
  rawSource: string | undefined,
  adapter: MediaCacheAdapter | null,
): { resolvedSource: string | undefined; needsAsyncResolve: boolean } {
  if (!rawSource) return { resolvedSource: undefined, needsAsyncResolve: false }
  if (!adapter || !adapter.canCacheUrl(rawSource)) {
    return { resolvedSource: rawSource, needsAsyncResolve: false }
  }
  const cached = adapter.peekObjectUrl(rawSource)
  if (cached) return { resolvedSource: cached, needsAsyncResolve: false }
  return { resolvedSource: undefined, needsAsyncResolve: true }
}

const onlineReconnectListeners = new Set<() => void>()

function handleWindowOnline() {
  for (const listener of [...onlineReconnectListeners]) listener()
}

function subscribeWindowOnline(listener: () => void): () => void {
  if (onlineReconnectListeners.size === 0) {
    window.addEventListener("online", handleWindowOnline)
  }
  onlineReconnectListeners.add(listener)
  return () => {
    if (!onlineReconnectListeners.delete(listener)) return
    if (onlineReconnectListeners.size === 0) {
      window.removeEventListener("online", handleWindowOnline)
    }
  }
}

function isImmediateLocalSource(source?: string): boolean {
  return Boolean(source && source.startsWith("blob:"))
}

const MAX_KNOWN_LOADED_IMAGE_SOURCES = 500
const knownLoadedSources = new Set<string>()

function isKnownLoadedSource(source?: string): boolean {
  return Boolean(source && !source.startsWith("data:") && knownLoadedSources.has(source))
}

function markKnownLoadedSource(source?: string): void {
  if (!source || isImmediateLocalSource(source) || source.startsWith("data:")) return
  knownLoadedSources.delete(source)
  knownLoadedSources.add(source)
  if (knownLoadedSources.size > MAX_KNOWN_LOADED_IMAGE_SOURCES) {
    knownLoadedSources.delete(knownLoadedSources.values().next().value!)
  }
}

export function clearKnownLoadedImageSources(): void {
  knownLoadedSources.clear()
}

type AttemptState = {
  attempt: number
  status: RemoteImageStatus
  image?: HTMLImageElement
  source?: string
  resolvedSource?: string
  retainedSource?: string
  settledWithoutFade?: boolean
}

type AttemptAction =
  | { type: "ready"; attempt: number; image: HTMLImageElement; source?: string; synchronous?: boolean }
  | { type: "error"; attempt: number; source?: string }
  | { type: "retry"; resolvedSource?: string }
  | { type: "source"; source?: string; resolvedSource?: string }
  | { type: "resolved"; attempt: number; source?: string; resolvedSource?: string; bumpAttempt?: boolean }

function nextRetainedSource(state: AttemptState, retainImage: boolean): string | undefined {
  if (!retainImage) return undefined
  const activeSource = state.resolvedSource ?? state.source
  if (
    activeSource
    && (state.status === "ready" || (isImmediateLocalSource(activeSource) && state.status !== "error"))
  ) {
    return activeSource
  }
  return state.retainedSource
}

function reduceAttempt(state: AttemptState, action: AttemptAction, retainImage: boolean): AttemptState {
  if (action.type === "source" && action.source === state.source) {
    if (state.resolvedSource === undefined && action.resolvedSource !== undefined) {
      return { ...state, resolvedSource: action.resolvedSource }
    }
    return state
  }
  if (action.type === "retry" || action.type === "source") {
    return {
      attempt: state.attempt + 1,
      status: "pending",
      source: action.type === "source" ? action.source : state.source,
      resolvedSource: action.resolvedSource,
      image: retainImage ? state.image : undefined,
      retainedSource: action.type === "source"
        ? nextRetainedSource(state, retainImage)
        : (retainImage ? state.retainedSource : undefined),
      settledWithoutFade: false,
    }
  }
  if (state.attempt !== action.attempt || state.source !== action.source || state.status !== "pending") return state
  if (action.type === "resolved") {
    if (state.resolvedSource === action.resolvedSource && !action.bumpAttempt) return state
    return {
      ...state,
      attempt: action.bumpAttempt ? state.attempt + 1 : state.attempt,
      resolvedSource: action.resolvedSource,
    }
  }
  const activeSource = state.resolvedSource ?? state.source
  return action.type === "ready"
    ? {
        attempt: state.attempt,
        source: state.source,
        resolvedSource: state.resolvedSource,
        status: "ready",
        image: action.image,
        retainedSource: undefined,
        settledWithoutFade: Boolean(
          action.synchronous
          || state.retainedSource
          || isImmediateLocalSource(activeSource)
          || isKnownLoadedSource(state.source),
        ),
      }
    : {
        attempt: state.attempt,
        source: state.source,
        resolvedSource: state.resolvedSource,
        status: "error",
        retainedSource: undefined,
        settledWithoutFade: false,
      }
}

export function useRemoteImageAttempt({ source, retainImage = false }: { source?: string; retainImage?: boolean }) {
  const contextAdapter = useContext(MediaCacheAdapterContext)
  const adapter = contextAdapter ?? getMediaCacheAdapter()
  const sync = resolveSyncSource(source, adapter)
  const store = useCreateStore({
    attempt: 0,
    status: "pending",
    source,
    resolvedSource: sync.resolvedSource,
    retainedSource: undefined,
    settledWithoutFade: false,
    active: true,
    generation: 0,
  } as AttemptState & { active: boolean; generation: number })
  const node = useRef<HTMLImageElement | null>(null)
  const blobLeases = useRef(new Map<string, () => void>())
  const pendingResolve = useRef<{ source: string; attempt: number; generation: number } | null>(null)
  const state = useSelector(store, (value) => value)
  const sourceChanged = state.source !== source
  const effectiveResolvedSource = sourceChanged ? sync.resolvedSource : (state.resolvedSource ?? sync.resolvedSource)

  const syncBlobLeases = useCallback((urls: readonly (string | undefined)[]) => {
    const desired = new Set<string>()
    for (const url of urls) {
      if (url && isImmediateLocalSource(url)) desired.add(url)
    }
    for (const url of desired) {
      if (!blobLeases.current.has(url)) blobLeases.current.set(url, retainBlobUrl(url))
    }
    for (const [url, release] of blobLeases.current) {
      if (!desired.has(url)) {
        blobLeases.current.delete(url)
        release()
      }
    }
  }, [])

  const releaseAllBlobLeases = useCallback(() => {
    for (const release of blobLeases.current.values()) release()
    blobLeases.current.clear()
  }, [])

  const dispatch = useCallback((action: AttemptAction, generation = store.get().generation) => store.setState((current) => {
    if (!current.active || current.generation !== generation) return current
    const next = reduceAttempt(current, action, retainImage)
    if (next === current) return current
    if (action.type === "ready" && next.status === "ready") markKnownLoadedSource(next.source)
    else if (action.type === "error" && next.status === "error" && next.source) knownLoadedSources.delete(next.source)
    return { ...next, active: current.active, generation: current.generation }
  }), [retainImage, store])

  const startAsyncResolve = useCallback((rawSource: string, attempt: number, generation: number) => {
    if (!adapter) return
    const existing = pendingResolve.current
    if (
      existing
      && existing.source === rawSource
      && existing.attempt === attempt
      && existing.generation === generation
    ) {
      return
    }
    const token = { source: rawSource, attempt, generation }
    pendingResolve.current = token
    void adapter.readCachedObjectUrl(rawSource).then(
      (blobUrl) => {
        if (pendingResolve.current === token) pendingResolve.current = null
        const current = store.get()
        if (
          !current.active
          || current.generation !== generation
          || current.source !== rawSource
          || current.attempt !== attempt
          || current.status !== "pending"
        ) {
          return
        }
        const nextResolved = blobUrl ?? rawSource
        syncBlobLeases([nextResolved, current.retainedSource])
        dispatch({ type: "resolved", attempt, source: rawSource, resolvedSource: nextResolved }, generation)
      },
      () => {
        if (pendingResolve.current === token) pendingResolve.current = null
        const current = store.get()
        if (
          !current.active
          || current.generation !== generation
          || current.source !== rawSource
          || current.attempt !== attempt
          || current.status !== "pending"
        ) {
          return
        }
        dispatch({ type: "resolved", attempt, source: rawSource, resolvedSource: rawSource }, generation)
      },
    )
  }, [adapter, dispatch, store, syncBlobLeases])

  const matchesSource = useCallback((image: HTMLImageElement) => {
    const target = store.get().resolvedSource ?? effectiveResolvedSource
    return target !== undefined && (
      image === node.current
      && image.getAttribute("src") === target
      && (!image.currentSrc || image.currentSrc === image.src)
    )
  }, [effectiveResolvedSource, store])

  const decode = useCallback(async (image: HTMLImageElement, attempt: number) => {
    const current = store.get()
    if (
      !matchesSource(image)
      || current.source !== source
      || current.attempt !== attempt
      || current.status !== "pending"
      || !current.active
    ) {
      return
    }
    const generation = store.get().generation
    try {
      await image.decode?.()
    } catch {
      if (matchesSource(image)) dispatch({ type: "error", attempt, source }, generation)
      return
    }
    if (!matchesSource(image)) return
    if (image.naturalWidth <= 0 || image.naturalHeight <= 0) {
      dispatch({ type: "error", attempt, source }, generation)
      return
    }
    if (adapter && source && current.resolvedSource === source && adapter.canCacheUrl(source)) {
      adapter.warmCache(source)
    }
    dispatch({ type: "ready", attempt, image, source }, generation)
  }, [adapter, store, dispatch, matchesSource, source])

  const checkComplete = useCallback((image: HTMLImageElement) => {
    const current = store.get()
    if (!image.complete || !matchesSource(image) || current.source !== source) return
    if (current.status === "ready") return
    if (image.naturalWidth <= 0 || image.naturalHeight <= 0) {
      dispatch({ type: "error", attempt: current.attempt, source })
      return
    }
    if (adapter && source && current.resolvedSource === source && adapter.canCacheUrl(source)) {
      adapter.warmCache(source)
    }
    dispatch({ type: "ready", attempt: current.attempt, image, source, synchronous: true })
  }, [adapter, dispatch, matchesSource, source, store])

  const imageRef = useCallback<RefCallback<HTMLImageElement>>((image) => {
    node.current = image
    if (image) checkComplete(image)
  }, [checkComplete])

  const retry = useCallback(() => {
    const current = store.get()
    if (source === undefined || current.source !== source || !current.active) return
    const nextSync = resolveSyncSource(source, adapter)
    dispatch({ type: "retry", resolvedSource: nextSync.resolvedSource })
    const updated = store.get()
    if (updated.active) syncBlobLeases([updated.resolvedSource, updated.retainedSource])
    if (nextSync.needsAsyncResolve) {
      startAsyncResolve(source, updated.attempt, updated.generation)
      return
    }
    const image = node.current
    if (nextSync.resolvedSource !== undefined && image?.getAttribute("src") === nextSync.resolvedSource) {
      image.src = nextSync.resolvedSource
    }
  }, [adapter, dispatch, source, startAsyncResolve, store, syncBlobLeases])

  const recheckImage = useEffectEvent((resuming: boolean) => {
    const current = store.get()
    syncBlobLeases([current.resolvedSource, current.retainedSource])
    if (current.source && current.resolvedSource === undefined && current.status === "pending") {
      const nextSync = resolveSyncSource(current.source, adapter)
      if (nextSync.resolvedSource !== undefined) {
        syncBlobLeases([nextSync.resolvedSource, current.retainedSource])
        dispatch(
          {
            type: "resolved",
            attempt: current.attempt,
            source: current.source,
            resolvedSource: nextSync.resolvedSource,
          },
          current.generation,
        )
      } else if (nextSync.needsAsyncResolve) {
        startAsyncResolve(current.source, current.attempt, current.generation)
      }
    }
    if (node.current) checkComplete(node.current)
    if (resuming && store.get().status === "error") retry()
  })
  useLayoutEffect(() => {
    const resuming = !store.get().active
    store.setState((current) => ({ ...current, active: true }))
    recheckImage(resuming)
    return () => {
      pendingResolve.current = null
      store.setState((current) => ({ ...current, active: false, generation: current.generation + 1 }))
      releaseAllBlobLeases()
    }
  }, [releaseAllBlobLeases, store])

  const syncSourceAndLeases = useEffectEvent((nextSource: string | undefined) => {
    const nextSync = resolveSyncSource(nextSource, adapter)
    dispatch({ type: "source", source: nextSource, resolvedSource: nextSync.resolvedSource })
    const current = store.get()
    if (current.active) syncBlobLeases([current.resolvedSource, current.retainedSource])
    if (current.active && nextSource && current.resolvedSource === undefined && nextSync.needsAsyncResolve) {
      startAsyncResolve(nextSource, current.attempt, current.generation)
    }
    if (node.current) checkComplete(node.current)
  })
  useLayoutEffect(() => {
    syncSourceAndLeases(source)
  }, [source, adapter, state.retainedSource])

  const onLoad = useCallback((event: SyntheticEvent<HTMLImageElement>) => {
    const current = store.get()
    void decode(event.currentTarget, current.attempt)
  }, [decode, store])

  const onImageError = useCallback((event: SyntheticEvent<HTMLImageElement>) => {
    const current = store.get()
    if (!matchesSource(event.currentTarget)) return
    if (
      source !== undefined
      && current.resolvedSource
      && current.resolvedSource !== source
      && isImmediateLocalSource(current.resolvedSource)
    ) {
      syncBlobLeases([source, current.retainedSource])
      dispatch({ type: "resolved", attempt: current.attempt, source, resolvedSource: source, bumpAttempt: true })
      return
    }
    dispatch({ type: "error", attempt: current.attempt, source })
  }, [dispatch, matchesSource, source, store, syncBlobLeases])

  const retryAfterReconnect = useEffectEvent(() => {
    if (store.get().status !== "ready") retry()
  })
  useEffect(() => {
    if (source === undefined) return
    return subscribeWindowOnline(() => retryAfterReconnect())
  }, [source])

  const effectiveStatus: RemoteImageStatus = sourceChanged ? "pending" : state.status
  const effectiveAttempt = sourceChanged ? state.attempt + 1 : state.attempt
  const effectiveRetainedSource = sourceChanged
    ? nextRetainedSource(state, retainImage)
    : state.retainedSource
  const immediate = isImmediateLocalSource(effectiveResolvedSource)
    || isImmediateLocalSource(source)
    || isKnownLoadedSource(source)
    || (!sourceChanged && Boolean(state.settledWithoutFade))

  return [
    effectiveStatus,
    effectiveAttempt,
    state.image,
    imageRef,
    onLoad,
    onImageError,
    retry,
    {
      retainedSource: effectiveRetainedSource,
      immediate,
      resolvedSource: effectiveResolvedSource,
    },
  ] as const
}
