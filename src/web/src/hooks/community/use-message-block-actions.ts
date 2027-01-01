"use client"

import * as m from "#paraglide/messages"
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from "react"
import type { DiagramPlugin } from "streamdown/core"
import { registerAccountStorageResetListener } from "@/lib/account-storage-reset"
import { analyticsNowMs, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { copyRichTextToClipboard, copyTextToClipboard } from "@/lib/clipboard"
import {
  isAlookDefaultMermaidPlugin,
  MERMAID_SECURITY_CONFIG,
} from "@/lib/mermaid-security-config"
import { sanitizeMermaidSvg } from "@/lib/mermaid-svg-sanitizer"

const OVERFLOW_EPSILON_PX = 1
const COPY_FEEDBACK_MS = 2000
export const MESSAGE_BLOCK_EXPANDED_STORAGE_KEY = "alook:message-block-expanded:v1"
const MESSAGE_BLOCK_EXPANDED_LRU_CAP = 200
const COLLAPSED_OVERRIDE_PREFIX = "!collapsed:"

const expandedStoreListeners = new Set<() => void>()
let expandedCacheInitialized = false
let cachedExpandedKeys: string[] = []
let cachedExpandedSet = new Set<string>()
let storageEventSubscribed = false

function parseExpandedKeys(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const unique: string[] = []
    const seen = new Set<string>()
    for (const item of parsed) {
      if (typeof item === "string" && item.length > 0 && !seen.has(item)) {
        seen.add(item)
        unique.push(item)
      }
    }
    return unique.length > MESSAGE_BLOCK_EXPANDED_LRU_CAP
      ? unique.slice(-MESSAGE_BLOCK_EXPANDED_LRU_CAP)
      : unique
  } catch {
    return []
  }
}

function hydrateExpandedCache() {
  if (typeof window === "undefined") return
  try {
    const raw = window.localStorage.getItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY)
    cachedExpandedKeys = parseExpandedKeys(raw)
    cachedExpandedSet = new Set(cachedExpandedKeys)
  } catch {
    cachedExpandedKeys = []
    cachedExpandedSet = new Set()
  }
  expandedCacheInitialized = true
}

function getExpandedSetSnapshot(): Set<string> {
  if (typeof window === "undefined") return cachedExpandedSet
  if (!expandedCacheInitialized) hydrateExpandedCache()
  return cachedExpandedSet
}

function notifyExpandedListeners() {
  for (const listener of expandedStoreListeners) {
    listener()
  }
}

function resetPersistedBlockExpandedCache() {
  expandedCacheInitialized = false
  cachedExpandedKeys = []
  cachedExpandedSet = new Set()
  notifyExpandedListeners()
}

registerAccountStorageResetListener(resetPersistedBlockExpandedCache)

function handleWindowStorageEvent(event: StorageEvent) {
  if (event.key !== null && event.key !== MESSAGE_BLOCK_EXPANDED_STORAGE_KEY) return
  hydrateExpandedCache()
  notifyExpandedListeners()
}

function subscribeExpandedStore(listener: () => void): () => void {
  expandedStoreListeners.add(listener)
  if (typeof window !== "undefined" && !storageEventSubscribed) {
    window.addEventListener("storage", handleWindowStorageEvent)
    storageEventSubscribed = true
  }
  return () => {
    expandedStoreListeners.delete(listener)
    if (typeof window !== "undefined" && storageEventSubscribed && expandedStoreListeners.size === 0) {
      window.removeEventListener("storage", handleWindowStorageEvent)
      storageEventSubscribed = false
      expandedCacheInitialized = false
      cachedExpandedKeys = []
      cachedExpandedSet = new Set()
    }
  }
}

function resolvePersistedExpanded(entries: Set<string>, key: string, defaultExpanded: boolean): boolean {
  return defaultExpanded ? !entries.has(`${COLLAPSED_OVERRIDE_PREFIX}${key}`) : entries.has(key)
}

function writePersistedExpandedState(key: string, nextExpanded: boolean, defaultExpanded: boolean) {
  if (typeof window === "undefined") return
  try {
    if (!expandedCacheInitialized) hydrateExpandedCache()
    const collapsedEntry = `${COLLAPSED_OVERRIDE_PREFIX}${key}`
    const current = cachedExpandedKeys.filter((entry) => entry !== key && entry !== collapsedEntry)
    if (nextExpanded !== defaultExpanded) {
      current.push(defaultExpanded ? collapsedEntry : key)
      if (current.length > MESSAGE_BLOCK_EXPANDED_LRU_CAP) {
        current.splice(0, current.length - MESSAGE_BLOCK_EXPANDED_LRU_CAP)
      }
    }
    if (current.length === 0) {
      window.localStorage.removeItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY)
      cachedExpandedKeys = []
      cachedExpandedSet = new Set()
    } else {
      const serialized = JSON.stringify(current)
      window.localStorage.setItem(MESSAGE_BLOCK_EXPANDED_STORAGE_KEY, serialized)
      cachedExpandedKeys = current
      cachedExpandedSet = new Set(current)
    }
    expandedCacheInitialized = true
    notifyExpandedListeners()
  } catch {
    // Ignore storage quota or restricted-mode errors.
  }
}

export function hashBlockContent(input: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index++) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

export function usePersistedBlockExpanded(
  storageKey: string | null | undefined,
  options?: { defaultExpanded?: boolean },
): [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const defaultExpanded = options?.defaultExpanded ?? false
  const [localExpanded, setLocalExpanded] = useState(defaultExpanded)
  const persistedExpanded = useSyncExternalStore(
    subscribeExpandedStore,
    () => (storageKey ? resolvePersistedExpanded(getExpandedSetSnapshot(), storageKey, defaultExpanded) : defaultExpanded),
    () => defaultExpanded,
  )

  const expanded = storageKey ? persistedExpanded : localExpanded

  const setExpanded = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      if (!storageKey) {
        setLocalExpanded(next)
        return
      }
      const current = resolvePersistedExpanded(getExpandedSetSnapshot(), storageKey, defaultExpanded)
      const resolved = typeof next === "function" ? next(current) : next
      writePersistedExpandedState(storageKey, resolved, defaultExpanded)
    },
    [storageKey, defaultExpanded],
  )

  return [expanded, setExpanded]
}

export function useCopyFeedback(timeoutMs = COPY_FEEDBACK_MS) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const armCopied = useCallback(() => {
    setCopied(true)
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      setCopied(false)
    }, timeoutMs)
  }, [timeoutMs])

  const copyText = useCallback(async (text: string): Promise<boolean> => {
    try {
      await copyTextToClipboard(text)
      armCopied()
      return true
    } catch {
      return false
    }
  }, [armCopied])

  const copyTable = useCallback(async (html: string, markdown: string): Promise<boolean> => {
    try {
      await copyRichTextToClipboard({ html, plainText: markdown })
      armCopied()
      return true
    } catch {
      return false
    }
  }, [armCopied])

  return { copied, copyText, copyTable }
}

type BlockOverflowMeasureTask = {
  read: () => boolean | null
  write: (next: boolean) => void
}

const blockOverflowTargets = new Map<Element, Set<BlockOverflowMeasureTask>>()
let sharedBlockOverflowObserver: ResizeObserver | null = null
let sharedBlockOverflowObserverCtor: typeof ResizeObserver | null = null

function flushBlockOverflowTaskBatch(tasks: Iterable<BlockOverflowMeasureTask>) {
  const list = Array.from(tasks)
  if (list.length === 0) return
  const results = list.map((task) => task.read())
  for (let i = 0; i < list.length; i += 1) {
    const next = results[i]
    if (next !== null) list[i]!.write(next)
  }
}

function getSharedBlockOverflowObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === "undefined") return null
  if (!sharedBlockOverflowObserver || sharedBlockOverflowObserverCtor !== ResizeObserver) {
    sharedBlockOverflowObserver?.disconnect()
    sharedBlockOverflowObserverCtor = ResizeObserver
    sharedBlockOverflowObserver = new ResizeObserver((entries) => {
      const batch = new Set<BlockOverflowMeasureTask>()
      const sources = entries.length === 0
        ? blockOverflowTargets.values()
        : entries.map((entry) => blockOverflowTargets.get(entry.target))
      for (const listeners of sources) {
        if (!listeners) continue
        for (const task of listeners) batch.add(task)
      }
      flushBlockOverflowTaskBatch(batch)
    })
  }
  return sharedBlockOverflowObserver
}

function observeBlockOverflowElement(el: Element, task: BlockOverflowMeasureTask) {
  const observer = getSharedBlockOverflowObserver()
  if (!observer) return
  let listeners = blockOverflowTargets.get(el)
  if (!listeners) {
    listeners = new Set()
    blockOverflowTargets.set(el, listeners)
    observer.observe(el)
  }
  listeners.add(task)
}

function unobserveBlockOverflowElement(el: Element, task: BlockOverflowMeasureTask) {
  const listeners = blockOverflowTargets.get(el)
  if (!listeners) return
  listeners.delete(task)
  if (listeners.size === 0) {
    blockOverflowTargets.delete(el)
    sharedBlockOverflowObserver?.unobserve(el)
  }
}

export function useBlockVerticalOverflow(
  rootRef: RefObject<HTMLElement | null>,
  expanded: boolean,
  innerSelector?: string,
  contentKey?: string,
  collapsedMaxHeightPx?: number,
): boolean {
  const [overflowing, setOverflowing] = useState(false)

  useEffect(() => {
    if (expanded && collapsedMaxHeightPx === undefined) return
    const root = rootRef.current
    if (!root) return

    const resolveTarget = (): HTMLElement | null => {
      if (!innerSelector) return root
      return root.querySelector<HTMLElement>(innerSelector)
    }

    const readOverflow = (): boolean | null => {
      const target = resolveTarget()
      if (!target) return null
      return collapsedMaxHeightPx !== undefined
        ? (
            expanded
              ? Math.max(target.scrollHeight, target.clientHeight) > collapsedMaxHeightPx + OVERFLOW_EPSILON_PX
              : target.scrollHeight - target.clientHeight > OVERFLOW_EPSILON_PX
                || target.scrollHeight > collapsedMaxHeightPx + OVERFLOW_EPSILON_PX
          )
        : target.scrollHeight - target.clientHeight > OVERFLOW_EPSILON_PX
    }

    const task: BlockOverflowMeasureTask = {
      read: readOverflow,
      write: (next) => setOverflowing((prev) => (prev === next ? prev : next)),
    }

    const measure = () => {
      const next = readOverflow()
      if (next !== null) task.write(next)
    }

    let observedTarget: HTMLElement | null = resolveTarget()
    let observedChild: Element | null = observedTarget?.firstElementChild ?? null
    const hasResizeObserver = typeof ResizeObserver !== "undefined"

    if (hasResizeObserver && observedTarget) {
      observeBlockOverflowElement(observedTarget, task)
      if (observedChild) observeBlockOverflowElement(observedChild, task)
    } else {
      measure()
    }

    const syncObserved = () => {
      if (!hasResizeObserver) return
      const nextTarget = resolveTarget()
      const nextChild = nextTarget?.firstElementChild ?? null
      if (observedTarget !== nextTarget) {
        if (observedTarget) unobserveBlockOverflowElement(observedTarget, task)
        observedTarget = nextTarget
        if (observedTarget) observeBlockOverflowElement(observedTarget, task)
      }
      if (observedChild !== nextChild) {
        if (observedChild) unobserveBlockOverflowElement(observedChild, task)
        observedChild = nextChild
        if (observedChild) observeBlockOverflowElement(observedChild, task)
      }
    }

    const mutationObserver = typeof MutationObserver !== "undefined"
      ? new MutationObserver(() => {
          syncObserved()
          if (!hasResizeObserver || !observedTarget) {
            measure()
          }
        })
      : null

    mutationObserver?.observe(root, { childList: true, subtree: true })

    return () => {
      if (observedTarget) unobserveBlockOverflowElement(observedTarget, task)
      if (observedChild) unobserveBlockOverflowElement(observedChild, task)
      mutationObserver?.disconnect()
    }
  }, [rootRef, expanded, innerSelector, contentKey, collapsedMaxHeightPx])

  return overflowing
}

let mermaidRenderCounter = 0
const MERMAID_SVG_CACHE_LIMIT = 64
const mermaidSvgCache = new Map<string, string>()

function writeMermaidSvgCache(cacheKey: string, svg: string): void {
  mermaidSvgCache.delete(cacheKey)
  mermaidSvgCache.set(cacheKey, svg)
  if (mermaidSvgCache.size > MERMAID_SVG_CACHE_LIMIT) {
    const oldest = mermaidSvgCache.keys().next().value
    if (oldest !== undefined) mermaidSvgCache.delete(oldest)
  }
}

export function clearMermaidSvgCache(): void {
  mermaidSvgCache.clear()
}

const themeSignatureListeners = new Set<(signature: string) => void>()
let sharedThemeObserver: MutationObserver | null = null
let lastObservedThemeSignature: string | null = null

function readThemeSignature(): string {
  if (typeof document === "undefined") return "light"
  const el = document.documentElement
  const mode = el.classList.contains("dark") ? "dark" : "light"
  const colorMode = el.getAttribute("data-color-mode") ?? ""
  const theme = el.getAttribute("data-theme") ?? ""
  const alookTheme = el.getAttribute("data-alook-theme") ?? ""
  return `${mode}:${colorMode}:${theme}:${alookTheme}`
}

function subscribeThemeSignature(listener: (signature: string) => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {}
  }
  themeSignatureListeners.add(listener)
  if (!sharedThemeObserver) {
    lastObservedThemeSignature = readThemeSignature()
    sharedThemeObserver = new MutationObserver(() => {
      const next = readThemeSignature()
      if (next === lastObservedThemeSignature) return
      lastObservedThemeSignature = next
      for (const notify of themeSignatureListeners) notify(next)
    })
    sharedThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-color-mode", "data-theme", "data-alook-theme"],
    })
  }
  return () => {
    themeSignatureListeners.delete(listener)
    if (themeSignatureListeners.size === 0 && sharedThemeObserver) {
      sharedThemeObserver.disconnect()
      sharedThemeObserver = null
      lastObservedThemeSignature = null
    }
  }
}

export type MermaidTelemetrySurface = "chat" | "doc" | "dashboard"

export function useMermaidDiagram(
  plugin: DiagramPlugin | undefined,
  chart: string,
  shareMode = false,
  options?: {
    telemetrySurface?: MermaidTelemetrySurface
    pluginPending?: boolean
  },
) {
  const telemetrySurface = options?.telemetrySurface
  const pluginPending = Boolean(options?.pluginPending)
  const [attempt, setAttempt] = useState(0)
  const [themeSignature, setThemeSignature] = useState(readThemeSignature)
  const cacheKey = `${shareMode ? "share" : "live"}\0${themeSignature}\0${chart}`
  const renderKey = `${attempt}\0${cacheKey}`
  const cachedSvg = plugin && attempt === 0 ? mermaidSvgCache.get(cacheKey) ?? null : null
  const [result, setResult] = useState<{
    key: string | null
    chart: string
    attempt: number
    svg: string | null
    error: string | null
  }>(() => (
    cachedSvg
      ? { key: renderKey, chart, attempt, svg: cachedSvg, error: null }
      : { key: null, chart, attempt, svg: null, error: null }
  ))

  useEffect(() => {
    const sync = (next: string) => setThemeSignature((prev) => (prev === next ? prev : next))
    sync(readThemeSignature())
    return subscribeThemeSignature(sync)
  }, [])

  useEffect(() => {
    if (!plugin) {
      if (!pluginPending && telemetrySurface) {
        trackAnalyticsEvent({
          kind: "operation",
          name: "diagram.render",
          surface: telemetrySurface,
          target: "mermaid",
          outcome: "error",
          errorCode: "plugin_unavailable",
        })
      }
      return
    }
    if (attempt === 0 && mermaidSvgCache.has(cacheKey)) {
      return
    }
    let cancelled = false
    const startedAt = analyticsNowMs()

    const id = `alook-mermaid-${++mermaidRenderCounter}`
    const isDefaultPlugin = isAlookDefaultMermaidPlugin(plugin)
    const renderPromise = shareMode
      ? isDefaultPlugin
        ? import("@/lib/streamdown-plugins").then((plugins) => plugins.renderMermaidForShare(id, chart))
        : plugin.getMermaid({
            ...MERMAID_SECURITY_CONFIG,
            secure: [...MERMAID_SECURITY_CONFIG.secure],
          }).render(id, chart)
      : plugin.getMermaid().render(id, chart)

    void renderPromise
      .then((rendered) => {
        if (cancelled) return
        const sanitizedSvg = isDefaultPlugin ? rendered.svg : sanitizeMermaidSvg(rendered.svg)
        const durationMs = Math.max(0, Math.round(analyticsNowMs() - startedAt))
        if (!sanitizedSvg) {
          if (telemetrySurface) {
            trackAnalyticsEvent({
              kind: "operation",
              name: "diagram.render",
              surface: telemetrySurface,
              target: "mermaid",
              outcome: "error",
              errorCode: "empty_svg_sanitized",
              durationMs,
            })
          }
          setResult((prev) => ({
            key: renderKey,
            chart,
            attempt,
            svg: prev.chart === chart ? prev.svg : null,
            error: m.community_messages_markdown_diagram_display_error(),
          }))
          return
        }
        writeMermaidSvgCache(cacheKey, sanitizedSvg)
        if (telemetrySurface) {
          trackAnalyticsEvent({
            kind: "operation",
            name: "diagram.render",
            surface: telemetrySurface,
            target: "mermaid",
            outcome: "ok",
            durationMs,
          })
        }
        setResult({ key: renderKey, chart, attempt, svg: sanitizedSvg, error: null })
      })
      .catch(() => {
        if (cancelled) return
        const durationMs = Math.max(0, Math.round(analyticsNowMs() - startedAt))
        if (telemetrySurface) {
          trackAnalyticsEvent({
            kind: "operation",
            name: "diagram.render",
            surface: telemetrySurface,
            target: "mermaid",
            outcome: "error",
            errorCode: "render_error",
            durationMs,
          })
        }
        setResult((prev) => ({
          key: renderKey,
          chart,
          attempt,
          svg: prev.chart === chart ? prev.svg : null,
          error: m.community_messages_markdown_diagram_display_error(),
        }))
      })

    return () => {
      cancelled = true
    }
  }, [plugin, pluginPending, telemetrySurface, chart, cacheKey, renderKey, attempt, shareMode])

  const retry = useCallback(() => {
    setAttempt((prev) => prev + 1)
  }, [])

  const sameChart = result.chart === chart
  const sameChartPrevSvg = sameChart ? result.svg : null
  const sameChartPrevError = sameChart && result.attempt === attempt ? result.error : null
  const resolvedSvg = result.key === renderKey ? result.svg : cachedSvg ?? sameChartPrevSvg
  const resolved = result.key === renderKey || cachedSvg !== null || sameChartPrevError !== null
  const loading = pluginPending || (Boolean(plugin) && !resolved)
  const error = pluginPending
    ? null
    : !plugin
      ? m.community_messages_markdown_diagrams_unavailable()
      : result.key === renderKey
        ? result.error
        : sameChartPrevError

  return { svg: resolvedSvg, error, loading, retry }
}

const MIN_DIAGRAM_ZOOM = 0.25
const MAX_DIAGRAM_ZOOM = 4
const DIAGRAM_ZOOM_STEP = 0.25

function clampZoom(scale: number): number {
  const clamped = Math.min(MAX_DIAGRAM_ZOOM, Math.max(MIN_DIAGRAM_ZOOM, scale))
  return Math.round(clamped * 100) / 100
}

export function useDiagramZoom() {
  const [view, setView] = useState({ scale: 1, x: 0, y: 0 })
  const [isDragging, setIsDragging] = useState(false)
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean } | null>(null)
  const suppressClickRef = useRef(false)

  const zoomIn = useCallback(() => {
    setView((prev) => ({ ...prev, scale: clampZoom(prev.scale + DIAGRAM_ZOOM_STEP) }))
  }, [])

  const zoomOut = useCallback(() => {
    setView((prev) => ({ ...prev, scale: clampZoom(prev.scale - DIAGRAM_ZOOM_STEP) }))
  }, [])

  const reset = useCallback(() => {
    setIsDragging(false)
    setView({ scale: 1, x: 0, y: 0 })
  }, [])

  const onWheel = useCallback((event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault()
    const direction = event.deltaY < 0 ? 1 : -1
    setView((prev) => ({ ...prev, scale: clampZoom(prev.scale + direction * DIAGRAM_ZOOM_STEP) }))
  }, [])

  const onPointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    suppressClickRef.current = false
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: view.x,
      originY: view.y,
      moved: false,
    }
  }, [view.x, view.y])

  const onPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.hypot(dx, dy) >= 4) {
      drag.moved = true
      setIsDragging(true)
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId)
      } catch {
        // Synthetic pointer events in tests may not support capture.
      }
    }
    if (drag.moved) {
      setView((prev) => ({ ...prev, x: drag.originX + dx, y: drag.originY + dy }))
    }
  }, [])

  const endDrag = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    if (drag.moved) {
      setIsDragging(false)
      suppressClickRef.current = true
    }
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Ignore release failures on synthetic events.
    }
  }, [])

  const onLostPointerCapture = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return
    endDrag(event)
  }, [endDrag])

  const consumeDragSuppression = useCallback(() => {
    if (!suppressClickRef.current) return false
    suppressClickRef.current = false
    return true
  }, [])

  const onKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === "+" || event.key === "=") {
      event.preventDefault()
      zoomIn()
    } else if (event.key === "-" || event.key === "_") {
      event.preventDefault()
      zoomOut()
    } else if (event.key === "0") {
      event.preventDefault()
      reset()
    }
  }, [reset, zoomIn, zoomOut])

  const isDefault = view.scale === 1 && view.x === 0 && view.y === 0
  const canZoomIn = view.scale < MAX_DIAGRAM_ZOOM
  const canZoomOut = view.scale > MIN_DIAGRAM_ZOOM

  return {
    view,
    isDragging,
    isDefault,
    canZoomIn,
    canZoomOut,
    zoomIn,
    zoomOut,
    reset,
    consumeDragSuppression,
    handlers: {
      onWheel,
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onLostPointerCapture,
      onKeyDown,
    },
  }
}

export function useTableScrollHints(
  hostRef: RefObject<HTMLElement | null>,
  viewportRef: RefObject<HTMLElement | null>,
  contentKey?: string,
): void {
  useEffect(() => {
    const host = hostRef.current
    const viewport = viewportRef.current
    if (!host || !viewport) return

    const sync = () => {
      const scrolledX = viewport.scrollLeft > OVERFLOW_EPSILON_PX
      const scrolledY = viewport.scrollTop > OVERFLOW_EPSILON_PX
      const hasMoreX = viewport.scrollLeft + viewport.clientWidth < viewport.scrollWidth - OVERFLOW_EPSILON_PX
      host.dataset.scrolledX = scrolledX ? "true" : "false"
      host.dataset.scrolledY = scrolledY ? "true" : "false"
      host.dataset.hasMoreX = hasMoreX ? "true" : "false"
    }

    sync()
    viewport.addEventListener("scroll", sync, { passive: true })

    const resizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(sync)
      : null
    resizeObserver?.observe(viewport)
    const contentChild = viewport.firstElementChild
    if (contentChild) resizeObserver?.observe(contentChild)

    return () => {
      viewport.removeEventListener("scroll", sync)
      resizeObserver?.disconnect()
    }
  }, [hostRef, viewportRef, contentKey])
}
