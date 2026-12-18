"use client"

import {
  useCallback,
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
  return Boolean(source && knownLoadedSources.has(source))
}

function markKnownLoadedSource(source?: string): void {
  if (!source || isImmediateLocalSource(source)) return
  knownLoadedSources.delete(source)
  knownLoadedSources.add(source)
  while (knownLoadedSources.size > MAX_KNOWN_LOADED_IMAGE_SOURCES) {
    const oldest = knownLoadedSources.values().next().value
    if (oldest === undefined) break
    knownLoadedSources.delete(oldest)
  }
}

function forgetKnownLoadedSource(source?: string): void {
  if (!source) return
  knownLoadedSources.delete(source)
}

export function clearKnownLoadedImageSources(): void {
  knownLoadedSources.clear()
}

type AttemptState = {
  attempt: number
  status: RemoteImageStatus
  image?: HTMLImageElement
  source?: string
  retainedSource?: string
  settledWithoutFade?: boolean
}

type AttemptAction =
  | { type: "ready"; attempt: number; image: HTMLImageElement; source?: string; synchronous?: boolean }
  | { type: "error"; attempt: number; source?: string }
  | { type: "retry" }
  | { type: "source"; source?: string }

function nextRetainedSource(state: AttemptState, retainImage: boolean): string | undefined {
  if (!retainImage) return undefined
  if (
    state.source
    && (state.status === "ready" || (isImmediateLocalSource(state.source) && state.status !== "error"))
  ) {
    return state.source
  }
  return state.retainedSource
}

function reduceAttempt(state: AttemptState, action: AttemptAction, retainImage: boolean): AttemptState {
  if (action.type === "source" && action.source === state.source) return state
  if (action.type === "retry" || action.type === "source") {
    return {
      attempt: state.attempt + 1,
      status: "pending",
      source: action.type === "source" ? action.source : state.source,
      image: retainImage ? state.image : undefined,
      retainedSource: action.type === "source"
        ? nextRetainedSource(state, retainImage)
        : (retainImage ? state.retainedSource : undefined),
      settledWithoutFade: false,
    }
  }
  if (state.attempt !== action.attempt || state.source !== action.source || state.status !== "pending") return state
  return action.type === "ready"
    ? {
        attempt: state.attempt,
        source: state.source,
        status: "ready",
        image: action.image,
        retainedSource: undefined,
        settledWithoutFade: Boolean(
          action.synchronous
          || state.retainedSource
          || isImmediateLocalSource(state.source)
          || isKnownLoadedSource(state.source),
        ),
      }
    : {
        attempt: state.attempt,
        source: state.source,
        status: "error",
        retainedSource: undefined,
        settledWithoutFade: false,
      }
}

export function useRemoteImageAttempt({ source, retainImage = false }: { source?: string; retainImage?: boolean }) {
  const store = useCreateStore({
    attempt: 0,
    status: "pending",
    source,
    retainedSource: undefined,
    settledWithoutFade: false,
    active: true,
    generation: 0,
  } as AttemptState & { active: boolean; generation: number })
  const node = useRef<HTMLImageElement | null>(null)
  const blobLeases = useRef(new Map<string, () => void>())
  const state = useSelector(store, (value) => value)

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
    else if (action.type === "error" && next.status === "error") forgetKnownLoadedSource(next.source)
    return { ...next, active: current.active, generation: current.generation }
  }), [retainImage, store])

  const matchesSource = useCallback((image: HTMLImageElement) => source !== undefined && (
    image === node.current
    && image.getAttribute("src") === source
    && (!image.currentSrc || image.currentSrc === image.src)
  ), [source])

  const decode = useCallback(async (image: HTMLImageElement, attempt: number) => {
    const current = store.get()
    if (!matchesSource(image) || current.source !== source || current.attempt !== attempt || current.status !== "pending" || !current.active) return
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
    dispatch({ type: "ready", attempt, image, source }, generation)
  }, [store, dispatch, matchesSource, source])

  const checkComplete = useCallback((image: HTMLImageElement) => {
    const current = store.get()
    if (!image.complete || !matchesSource(image) || current.source !== source) return
    if (current.status === "ready") return
    if (image.naturalWidth <= 0 || image.naturalHeight <= 0) {
      dispatch({ type: "error", attempt: current.attempt, source })
      return
    }
    dispatch({ type: "ready", attempt: current.attempt, image, source, synchronous: true })
  }, [dispatch, matchesSource, source, store])

  const imageRef = useCallback<RefCallback<HTMLImageElement>>((image) => {
    node.current = image
    if (image) checkComplete(image)
  }, [checkComplete])

  const retry = useCallback(() => {
    const current = store.get()
    if (source === undefined || current.source !== source || !current.active) return
    dispatch({ type: "retry" })
    const image = node.current
    if (source !== undefined && image?.getAttribute("src") === source) image.src = source
  }, [dispatch, source, store])

  const recheckImage = useEffectEvent((resuming: boolean) => {
    const current = store.get()
    syncBlobLeases([current.source, current.retainedSource])
    if (node.current) checkComplete(node.current)
    if (resuming && store.get().status === "error") retry()
  })
  useLayoutEffect(() => {
    const resuming = !store.get().active
    store.setState((current) => ({ ...current, active: true }))
    recheckImage(resuming)
    return () => {
      store.setState((current) => ({ ...current, active: false, generation: current.generation + 1 }))
      releaseAllBlobLeases()
    }
  }, [releaseAllBlobLeases, store])

  const syncSourceAndLeases = useEffectEvent((nextSource: string | undefined) => {
    dispatch({ type: "source", source: nextSource })
    const current = store.get()
    if (current.active) syncBlobLeases([current.source, current.retainedSource])
    if (node.current) checkComplete(node.current)
  })
  useLayoutEffect(() => {
    syncSourceAndLeases(source)
  }, [source, state.retainedSource])

  const onLoad = useCallback((event: SyntheticEvent<HTMLImageElement>) => {
    const current = store.get()
    void decode(event.currentTarget, current.attempt)
  }, [decode, store])

  const onImageError = useCallback((event: SyntheticEvent<HTMLImageElement>) => {
    const current = store.get()
    if (matchesSource(event.currentTarget)) dispatch({ type: "error", attempt: current.attempt, source })
  }, [dispatch, matchesSource, source, store])

  const retryAfterReconnect = useEffectEvent(() => {
    if (store.get().status !== "ready") retry()
  })
  useEffect(() => {
    if (source === undefined) return
    return subscribeWindowOnline(() => retryAfterReconnect())
  }, [source])

  const sourceChanged = state.source !== source
  const effectiveStatus: RemoteImageStatus = sourceChanged ? "pending" : state.status
  const effectiveAttempt = sourceChanged ? state.attempt + 1 : state.attempt
  const effectiveRetainedSource = sourceChanged
    ? nextRetainedSource(state, retainImage)
    : state.retainedSource
  const immediate = isImmediateLocalSource(source)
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
    },
  ] as const
}
