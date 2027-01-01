import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { tauriInvoke } from "@alook/shared/mode"
import { analyticsNowMs, trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { HTML_PREVIEW_THEME_VARIABLES } from "@/lib/community/media/html-preview-policy"
import {
  parseHtmlPreviewSelectionPayload,
  type IframeSelectionReport,
} from "@/lib/community/messages/message-selection-quote"
import { isOutdatedNativeError, parseTauriCommandError } from "@/lib/community/native-error"
import { formatTauriCommandError } from "@/lib/community/native-error-messages"
import { readComputedEmbedTheme } from "@/lib/theme/embed-theme"
import { THEME_PACK_CHANGE_EVENT, type ThemePackId } from "@/lib/theme/registry"
import { isThemeViewTransitionActive } from "@/lib/theme/registry-core"
import type { HtmlPreviewScrollMetrics } from "./use-html-preview-viewport"

const THEME_REVEAL_FALLBACK_MS = 280
const WARM_LOADING_SPINNER_DELAY_MS = 300
const SANDBOX_SHELL_TIMEOUT_MS = 3_000
const SANDBOX_SHELL_POST_LOAD_TIMEOUT_MS = 600

type FrameMessageListener = (event: MessageEvent<unknown>) => void
const htmlPreviewMessageListeners = new Set<FrameMessageListener>()

function dispatchHtmlPreviewMessage(event: MessageEvent<unknown>) {
  if (
    typeof event.data !== "object"
    || event.data === null
    || !("type" in event.data)
  ) {
    return
  }
  for (const listener of htmlPreviewMessageListeners) {
    listener(event)
  }
}

function subscribeHtmlPreviewMessage(listener: FrameMessageListener): () => void {
  if (typeof window === "undefined") return () => {}
  if (htmlPreviewMessageListeners.size === 0) {
    window.addEventListener("message", dispatchHtmlPreviewMessage)
  }
  htmlPreviewMessageListeners.add(listener)
  return () => {
    htmlPreviewMessageListeners.delete(listener)
    if (htmlPreviewMessageListeners.size === 0) {
      window.removeEventListener("message", dispatchHtmlPreviewMessage)
    }
  }
}

type HtmlPreviewColorScheme = "dark" | "light"
export type HtmlPreviewAnnotateRect = { top: number; left: number; width: number; height: number }
export type HtmlPreviewAnnotatePick = {
  id: number; tag: string; selector: string; text: string
  components?: string; source?: string; rect?: HtmlPreviewAnnotateRect
}
export type HtmlPreviewAnnotateBindings = {
  annotating: boolean; activePinId: number | null
  onAnnotatePick: (pick: HtmlPreviewAnnotatePick) => void
  onAnnotateEscape: () => void; onAnnotateReset: () => void
}
type AnnotateBridgeOptions = Partial<HtmlPreviewAnnotateBindings> & {
  onFrameNavigate?: (path: string) => void; expectedOrigin?: string; targetOrigin?: string
  bridgeToken?: string | null; skipReadyTimeout?: boolean
}

export function cleanAnnotateField(raw: unknown, maxLen: number): string {
  return typeof raw === "string"
    ? raw.slice(0, maxLen * 4).replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim().slice(0, maxLen)
    : ""
}

function cleanFramePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.slice(0, 1024).trim()
  return trimmed.startsWith("/") && !/^\/[/\\]/.test(trimmed) && !/\p{Cc}/u.test(trimmed)
    ? trimmed.slice(0, 512) : null
}

function parseAnnotateRect(raw: unknown): HtmlPreviewAnnotateRect | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const { top, left, width, height } = raw as Record<string, unknown>
  const vals = [top, left, width, height]
  if (!vals.every((v): v is number => typeof v === "number" && Number.isFinite(v))) return undefined
  return width as number >= 0 && height as number >= 0
    ? { top: top as number, left: left as number, width: width as number, height: height as number }
    : undefined
}

function parseHtmlPreviewAnnotatePick(data: Record<string, unknown>): HtmlPreviewAnnotatePick | null {
  if (typeof data.id !== "number" || !Number.isInteger(data.id) || data.id <= 0) return null
  const [tag, selector] = [cleanAnnotateField(data.tag, 32).toLowerCase(), cleanAnnotateField(data.selector, 200)]
  if (!tag || !selector) return null
  const [components, source, rect] = [
    cleanAnnotateField(data.components, 200), cleanAnnotateField(data.source, 200), parseAnnotateRect(data.rect),
  ]
  return {
    id: data.id, tag, selector, text: cleanAnnotateField(data.text, 160),
    ...(components ? { components } : {}), ...(source ? { source } : {}), ...(rect ? { rect } : {}),
  }
}

function parseHtmlPreviewColorScheme(value: unknown): HtmlPreviewColorScheme | null {
  return value === "dark" || value === "light" ? value : null
}

function resolveDarkTheme(resolvedTheme: string | undefined): boolean {
  if (resolvedTheme !== undefined) return resolvedTheme === "dark"
  return typeof document !== "undefined" && document.documentElement.classList.contains("dark")
}

export function useHtmlPreviewBridge({
  mounted,
  frameUrl = "__ready__",
  frameRef,
  resolvedTheme,
  themeRevisionKey,
  fontSheet,
  warm = false,
  sandboxMode = false,
  renderHtml,
  onSandboxUnavailable,
  recordHeight,
  reportScrollMetrics,
  onReady,
  onError,
  onSelectionChange,
  onSelectionClear,
  ...annotate
}: {
  mounted: boolean
  frameUrl?: string | null
  frameRef: RefObject<HTMLIFrameElement | null>
  resolvedTheme?: string
  themeRevisionKey?: string
  fontSheet?: string
  warm?: boolean
  sandboxMode?: boolean
  renderHtml?: string | null
  onSandboxUnavailable?: () => void
  recordHeight?: (height: number, naturalHeight?: number) => void
  reportScrollMetrics?: (metrics: HtmlPreviewScrollMetrics) => void
  onReady?: () => void
  onError?: () => void
  onSelectionChange?: (report: IframeSelectionReport) => void
  onSelectionClear?: (frame: HTMLIFrameElement) => void
} & AnnotateBridgeOptions) {
  const {
    annotating = false,
    activePinId,
    expectedOrigin = "null",
    targetOrigin = "*",
    bridgeToken = null,
    skipReadyTimeout = false,
  } = annotate
  const active = mounted && Boolean(frameUrl)
  const [prevSession, setPrevSession] = useState({ active, frameUrl, sandboxMode })
  const [bridgeState, setBridgeState] = useState<{
    attempt: number
    status: "loading" | "ready" | "error"
    themeApplied: boolean
    warmOnLoad: boolean
    warmLoadingElapsed: boolean
    frameColorScheme: HtmlPreviewColorScheme | null
  }>(() => ({
    attempt: 0,
    status: "loading",
    themeApplied: false,
    warmOnLoad: warm,
    warmLoadingElapsed: false,
    frameColorScheme: null,
  }))
  if (prevSession.active !== active || prevSession.frameUrl !== frameUrl || prevSession.sandboxMode !== sandboxMode) {
    setPrevSession({ active, frameUrl, sandboxMode })
    setBridgeState((prev) => ({
      ...prev,
      status: "loading",
      themeApplied: false,
      warmOnLoad: warm,
      warmLoadingElapsed: false,
      frameColorScheme: null,
    }))
  }

  const { attempt, status, themeApplied, warmOnLoad, warmLoadingElapsed, frameColorScheme } = bridgeState
  const readyRef = useRef(false)
  const themeAppliedRef = useRef(false)
  const frameListeningRef = useRef(false)
  const shellReadyRef = useRef(false)
  const renderHtmlSentRef = useRef(false)
  const sandboxFallbackTriggeredRef = useRef(false)
  const shellFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearLoadTimersRef = useRef<(() => void) | null>(null)
  const failSandboxRef = useRef<(() => void) | null>(null)
  const sentFontSheetRef = useRef<string | undefined>(undefined)
  const warmOnLoadRef = useRef(warmOnLoad)
  const annotateRef = useRef({
    ...annotate, annotating, expectedOrigin, targetOrigin, bridgeToken, skipReadyTimeout,
  })
  const latestRef = useRef({
    resolvedTheme,
    fontSheet,
    renderHtml,
    onSandboxUnavailable,
    recordHeight,
    reportScrollMetrics,
    onReady,
    onError,
    onSelectionChange,
    onSelectionClear,
  })
  useLayoutEffect(() => {
    warmOnLoadRef.current = warmOnLoad
    annotateRef.current = {
      ...annotate, annotating, expectedOrigin, targetOrigin, bridgeToken, skipReadyTimeout,
    }
    latestRef.current = {
      resolvedTheme,
      fontSheet,
      renderHtml,
      onSandboxUnavailable,
      recordHeight,
      reportScrollMetrics,
      onReady,
      onError,
      onSelectionChange,
      onSelectionClear,
    }
  }, [
    warmOnLoad,
    resolvedTheme,
    fontSheet,
    renderHtml,
    onSandboxUnavailable,
    recordHeight,
    reportScrollMetrics,
    onReady,
    onError,
    onSelectionChange,
    onSelectionClear,
    annotate,
    annotating,
    expectedOrigin,
    targetOrigin,
    bridgeToken,
    skipReadyTimeout,
  ])

  const nudgeRafRef = useRef<number | null>(null)
  const nudgedFrameRef = useRef<HTMLIFrameElement | null>(null)
  const clearNudgedFrame = useCallback(() => {
    if (!nudgedFrameRef.current) return
    nudgedFrameRef.current.style.transform = ""
    nudgedFrameRef.current = null
  }, [])
  const postToFrame = useCallback((message: Record<string, unknown>) => {
    const { targetOrigin: destOrigin, bridgeToken: token } = annotateRef.current
    const frame = frameRef.current
    frame?.contentWindow?.postMessage(token !== null ? { ...message, bridgeToken: token } : message, destOrigin)
    if (!frame || typeof requestAnimationFrame !== "function") return
    if (nudgedFrameRef.current !== frame) clearNudgedFrame()
    nudgedFrameRef.current = frame
    frame.style.transform = "translateZ(0)"
    if (nudgeRafRef.current !== null) cancelAnimationFrame(nudgeRafRef.current)
    nudgeRafRef.current = requestAnimationFrame(() => {
      nudgeRafRef.current = requestAnimationFrame(() => {
        nudgeRafRef.current = null
        clearNudgedFrame()
      })
    })
  }, [clearNudgedFrame, frameRef])

  const clearShellFallbackTimer = useCallback(() => {
    if (shellFallbackTimerRef.current !== null) {
      clearTimeout(shellFallbackTimerRef.current)
      shellFallbackTimerRef.current = null
    }
  }, [])

  const triggerSandboxFallback = useCallback(() => {
    if (sandboxFallbackTriggeredRef.current || shellReadyRef.current || readyRef.current) return
    sandboxFallbackTriggeredRef.current = true
    clearShellFallbackTimer()
    if (latestRef.current.onSandboxUnavailable) {
      latestRef.current.onSandboxUnavailable()
      return
    }
    failSandboxRef.current?.()
  }, [clearShellFallbackTimer])

  const trySendRenderHtml = useCallback(() => {
    if (!sandboxMode || !shellReadyRef.current || renderHtmlSentRef.current) return
    const html = latestRef.current.renderHtml
    const contentWindow = frameRef.current?.contentWindow
    if (!html || !contentWindow) return
    renderHtmlSentRef.current = true
    contentWindow.postMessage({ type: "alook-html-render", html }, "*")
  }, [frameRef, sandboxMode])

  const postTheme = useCallback(() => {
    if (annotateRef.current.expectedOrigin !== "null") return
    const contentWindow = frameRef.current?.contentWindow
    if (!contentWindow) return
    const embed = readComputedEmbedTheme(
      frameRef.current ?? document.documentElement,
      resolveDarkTheme(latestRef.current.resolvedTheme),
      HTML_PREVIEW_THEME_VARIABLES,
    )
    const currentFontSheet = latestRef.current.fontSheet
    const payload: {
      type: "alook-html-theme"
      themeId: ThemePackId
      dark: boolean
      variables: Record<string, string>
      fontSheet?: string
    } = {
      type: "alook-html-theme",
      themeId: embed.themeId,
      dark: embed.dark,
      variables: embed.variables,
    }
    if (frameListeningRef.current && currentFontSheet && sentFontSheetRef.current !== currentFontSheet) {
      payload.fontSheet = currentFontSheet
      sentFontSheetRef.current = currentFontSheet
    }
    contentWindow.postMessage(payload, "*")
  }, [frameRef])

  useEffect(() => {
    if (!active) return
    readyRef.current = false
    themeAppliedRef.current = false
    frameListeningRef.current = false
    shellReadyRef.current = false
    renderHtmlSentRef.current = false
    sandboxFallbackTriggeredRef.current = false
    clearShellFallbackTimer()
    sentFontSheetRef.current = undefined
    let timedOut = false
    let lastFrame: HTMLIFrameElement | null = frameRef.current
    let revealFallbackTimer: ReturnType<typeof setTimeout> | null = null
    if (sandboxMode) {
      shellFallbackTimerRef.current = setTimeout(triggerSandboxFallback, SANDBOX_SHELL_TIMEOUT_MS)
    }
    let warmSpinnerTimer: ReturnType<typeof setTimeout> | null = warmOnLoadRef.current
      ? setTimeout(() => {
          warmSpinnerTimer = null
          if (!readyRef.current && !timedOut) {
            setBridgeState((prev) => (
              prev.attempt === attempt && !prev.warmLoadingElapsed
                ? { ...prev, warmLoadingElapsed: true }
                : prev
            ))
          }
        }, WARM_LOADING_SPINNER_DELAY_MS)
      : null
    const clearWarmSpinnerTimer = () => {
      if (warmSpinnerTimer !== null) {
        clearTimeout(warmSpinnerTimer)
        warmSpinnerTimer = null
      }
    }
    const clearRevealFallback = () => {
      if (revealFallbackTimer !== null) {
        clearTimeout(revealFallbackTimer)
        revealFallbackTimer = null
      }
    }
    const clearHostedSelection = () => {
      const target = frameRef.current ?? lastFrame
      if (target) latestRef.current.onSelectionClear?.(target)
    }
    const markError = (force = false) => {
      if ((!force && readyRef.current) || timedOut) return
      timedOut = true
      clearTimeout(timeout)
      clearWarmSpinnerTimer()
      clearRevealFallback()
      clearShellFallbackTimer()
      clearHostedSelection()
      latestRef.current.onError?.()
      setBridgeState((prev) => (prev.attempt === attempt ? { ...prev, status: "error" } : prev))
    }
    failSandboxRef.current = markError
    const timeout = setTimeout(() => markError(), 15_000)
    if (skipReadyTimeout) clearTimeout(timeout)
    clearLoadTimersRef.current = () => {
      clearTimeout(timeout)
      clearWarmSpinnerTimer()
    }
    const unsubscribeMessage = subscribeHtmlPreviewMessage((event) => {
      const ann = annotateRef.current
      if (
        timedOut
        || event.origin !== ann.expectedOrigin
        || !frameRef.current?.contentWindow
        || event.source !== frameRef.current.contentWindow
      ) return
      const data = event.data as Record<string, unknown>
      if (ann.bridgeToken !== null && data.bridgeToken !== ann.bridgeToken) return
      if (data.type === "alook-html-annotate-nav") {
        const navPath = cleanFramePath(data.path)
        if (navPath) ann.onFrameNavigate?.(navPath)
        return
      }
      if (sandboxMode && data.type === "alook-html-shell-ready") {
        clearShellFallbackTimer()
        shellReadyRef.current = true
        trySendRenderHtml()
        return
      }
      if (sandboxMode && data.type === "alook-html-render-error") {
        markError(true)
        return
      }
      if (data.type === "alook-html-theme-request") {
        frameListeningRef.current = true
        postTheme()
      }
      if (data.type === "alook-html-theme-applied") {
        frameListeningRef.current = true
        themeAppliedRef.current = true
        clearRevealFallback()
        const colorScheme = parseHtmlPreviewColorScheme(data.colorScheme)
        setBridgeState((prev) => (
          prev.attempt === attempt
            ? {
                ...prev,
                themeApplied: true,
                frameColorScheme: colorScheme ?? prev.frameColorScheme,
              }
            : prev
        ))
      }
      if (data.type === "alook-html-scheme") {
        const colorScheme = parseHtmlPreviewColorScheme(data.colorScheme)
        if (colorScheme) {
          setBridgeState((prev) => (
            prev.attempt === attempt && prev.frameColorScheme !== colorScheme
              ? { ...prev, frameColorScheme: colorScheme }
              : prev
          ))
        }
      }
      if (data.type === "alook-html-ready") {
        const wasReady = readyRef.current
        const skipTheme = ann.expectedOrigin !== "null"
        clearTimeout(timeout)
        clearWarmSpinnerTimer()
        clearShellFallbackTimer()
        readyRef.current = true
        shellReadyRef.current = true
        frameListeningRef.current = true
        if (skipTheme) themeAppliedRef.current = true
        if (wasReady) ann.onAnnotateReset?.()
        const navPath = cleanFramePath(data.path)
        if (navPath) ann.onFrameNavigate?.(navPath)
        latestRef.current.onReady?.()
        setBridgeState((prev) => (
          prev.attempt === attempt ? { ...prev, status: "ready", ...(skipTheme ? { themeApplied: true } : {}) } : prev
        ))
        if (!skipTheme) postTheme()
        if (ann.annotating) {
          postToFrame({ type: "alook-html-annotate-mode", enabled: true })
          if (!wasReady && ann.activePinId !== undefined) {
            postToFrame({ type: "alook-html-annotate-pins", activeId: ann.activePinId })
          }
        }
        if (!skipTheme && !themeAppliedRef.current && revealFallbackTimer === null) {
          revealFallbackTimer = setTimeout(() => {
            revealFallbackTimer = null
            if (themeAppliedRef.current) return
            themeAppliedRef.current = true
            setBridgeState((prev) => (
              prev.attempt === attempt && !prev.themeApplied
                ? { ...prev, themeApplied: true }
                : prev
            ))
          }, THEME_REVEAL_FALLBACK_MS)
        }
      }
      if (
        data.type === "alook-html-height"
        && typeof data.height === "number"
        && Number.isFinite(data.height)
        && data.height > 0
      ) {
        const naturalHeight = typeof data.naturalHeight === "number"
          && Number.isFinite(data.naturalHeight)
          && data.naturalHeight > 0
          ? data.naturalHeight
          : undefined
        latestRef.current.recordHeight?.(data.height, naturalHeight)
      }
      if (
        data.type === "alook-html-scroll"
        && typeof data.scrollTop === "number"
        && typeof data.scrollHeight === "number"
        && typeof data.clientHeight === "number"
        && Number.isFinite(data.scrollTop)
        && Number.isFinite(data.scrollHeight)
        && Number.isFinite(data.clientHeight)
      ) {
        latestRef.current.reportScrollMetrics?.({
          scrollTop: data.scrollTop,
          scrollHeight: data.scrollHeight,
          clientHeight: data.clientHeight,
        })
      }
      if (readyRef.current && ann.annotating) {
        if (data.type === "alook-html-annotate-pick") {
          const pick = parseHtmlPreviewAnnotatePick(data)
          const navPath = cleanFramePath(data.path)
          if (navPath) ann.onFrameNavigate?.(navPath)
          if (pick) ann.onAnnotatePick?.(pick)
        } else if (data.type === "alook-html-annotate-escape") {
          ann.onAnnotateEscape?.()
        }
      }
      if (data.type === "alook-html-selection" && readyRef.current && !ann.annotating) {
        const parsed = parseHtmlPreviewSelectionPayload(data)
        const frame = frameRef.current
        if (parsed && frame) {
          lastFrame = frame
          latestRef.current.onSelectionChange?.({
            frame,
            selection: parsed,
            clearSelection: () => {
              if (frameRef.current === frame) {
                frame.contentWindow?.postMessage({ type: "alook-html-clear-selection" }, "*")
              }
            },
          })
        }
      }
    })
    const themeFrame = sandboxMode ? 0 : requestAnimationFrame(postTheme)
    return () => {
      readyRef.current = false
      themeAppliedRef.current = false
      frameListeningRef.current = false
      shellReadyRef.current = false
      renderHtmlSentRef.current = false
      sandboxFallbackTriggeredRef.current = false
      failSandboxRef.current = null
      sentFontSheetRef.current = undefined
      clearTimeout(timeout)
      clearWarmSpinnerTimer()
      clearRevealFallback()
      clearShellFallbackTimer()
      clearLoadTimersRef.current = null
      clearHostedSelection()
      if (themeFrame) cancelAnimationFrame(themeFrame)
      if (nudgeRafRef.current !== null) {
        cancelAnimationFrame(nudgeRafRef.current)
        nudgeRafRef.current = null
      }
      if (lastFrame) lastFrame.style.transform = ""
      clearNudgedFrame()
      unsubscribeMessage()
    }
  }, [
    active,
    attempt,
    frameUrl,
    expectedOrigin,
    bridgeToken,
    skipReadyTimeout,
    frameRef,
    postTheme,
    postToFrame,
    clearNudgedFrame,
    sandboxMode,
    clearShellFallbackTimer,
    triggerSandboxFallback,
    trySendRenderHtml,
  ])

  useEffect(() => {
    if (active && sandboxMode && renderHtml) {
      trySendRenderHtml()
    }
  }, [active, attempt, frameUrl, sandboxMode, renderHtml, trySendRenderHtml])

  useEffect(() => {
    if (!active || !frameListeningRef.current || expectedOrigin !== "null") return
    let pendingFrame: number | null = null
    const schedulePostTheme = () => {
      if (pendingFrame !== null) return
      if (typeof requestAnimationFrame !== "function") {
        postTheme()
        return
      }
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = null
        postTheme()
      })
    }
    if (isThemeViewTransitionActive()) {
      schedulePostTheme()
    } else {
      postTheme()
      schedulePostTheme()
    }
    const onPackChange = () => {
      if (isThemeViewTransitionActive()) schedulePostTheme()
      else postTheme()
    }
    window.addEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
    return () => {
      if (pendingFrame !== null) cancelAnimationFrame(pendingFrame)
      window.removeEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
    }
  }, [active, resolvedTheme, themeRevisionKey, fontSheet, expectedOrigin, postTheme])

  useEffect(() => {
    if (annotating && frameRef.current) latestRef.current.onSelectionClear?.(frameRef.current)
    if (active && frameListeningRef.current) postToFrame({ type: "alook-html-annotate-mode", enabled: annotating })
  }, [active, annotating, frameRef, postToFrame])

  useEffect(() => {
    if (!active || !frameListeningRef.current || activePinId === undefined) return
    postToFrame({ type: "alook-html-annotate-pins", activeId: activePinId })
  }, [active, activePinId, postToFrame])

  const handleFrameLoad = useCallback(() => {
    if (sandboxMode && !shellReadyRef.current && !readyRef.current) {
      frameRef.current?.contentWindow?.postMessage({ type: "alook-html-shell-ping" }, "*")
      clearShellFallbackTimer()
      shellFallbackTimerRef.current = setTimeout(triggerSandboxFallback, SANDBOX_SHELL_POST_LOAD_TIMEOUT_MS)
      return
    }
    if (annotateRef.current.skipReadyTimeout && !readyRef.current) {
      clearLoadTimersRef.current?.()
      const skipTheme = annotateRef.current.expectedOrigin !== "null"
      if (skipTheme) themeAppliedRef.current = true
      setBridgeState((prev) => (
        prev.status === "loading" ? { ...prev, status: "ready", ...(skipTheme ? { themeApplied: true } : {}) } : prev
      ))
    }
    if (!themeAppliedRef.current) {
      postTheme()
    }
  }, [clearShellFallbackTimer, frameRef, postTheme, sandboxMode, triggerSandboxFallback])

  const retry = useCallback(() => {
    annotateRef.current.onAnnotateReset?.()
    setBridgeState((prev) => ({
      attempt: prev.attempt + 1,
      status: "loading",
      themeApplied: false,
      warmOnLoad: false,
      warmLoadingElapsed: false,
      frameColorScheme: null,
    }))
  }, [])

  const effectiveStatus = active ? status : "loading"
  const error = effectiveStatus === "error"
  const showLoadingSpinner = effectiveStatus === "loading" && (!warmOnLoad || (active && warmLoadingElapsed))
  return {
    attempt,
    status: effectiveStatus,
    showLoadingSpinner,
    themeApplied: active && themeApplied,
    frameColorScheme: active ? frameColorScheme : null,
    handleFrameLoad,
    error,
    retry,
  }
}

export type LocalPreviewSession = {
  sessionId: string; proxyUrl: string; proxyOrigin: string; targetUrl: string; bridgeToken: string
}
type LocalPreviewState = {
  status: "idle" | "loading" | "ready" | "error"
  session: LocalPreviewSession | null
  errorMessage?: string | null
}
const IDLE_LOCAL: LocalPreviewState = { status: "idle", session: null, errorMessage: null }
const LOADING_LOCAL: LocalPreviewState = { status: "loading", session: null, errorMessage: null }
const closeLocal = (sessionId: string) =>
  void tauriInvoke<void>("local_preview_close", { sessionId }).catch(() => undefined)

export function useLocalPreviewSession(
  targetUrl: string, attempt: number, enabled: boolean, onUnsupported: () => void,
): LocalPreviewState {
  const requestKey = `${targetUrl}\0${attempt}`
  const [settled, setSettled] = useState<{ key: string; state: LocalPreviewState } | null>(null)
  const onUnsupportedRef = useRef(onUnsupported)
  useLayoutEffect(() => { onUnsupportedRef.current = onUnsupported }, [onUnsupported])

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    let activeSessionId: string | null = null
    const startedAt = analyticsNowMs()
    const track = (outcome: "ok" | "cancelled" | "error", errorCode?: string) => trackAnalyticsEvent({
      kind: "operation", name: "local_preview.open", surface: "local_preview", outcome,
      durationMs: Math.max(0, Math.round(analyticsNowMs() - startedAt)),
      ...(errorCode ? { errorCode } : {}),
    })
    void tauriInvoke<LocalPreviewSession>("local_preview_open", { targetUrl }).then(
      (session) => {
        if (cancelled) return closeLocal(session.sessionId)
        activeSessionId = session.sessionId
        track("ok")
        setSettled({ key: requestKey, state: { status: "ready", session, errorMessage: null } })
      },
      (error: unknown) => {
        if (cancelled) return
        if (isOutdatedNativeError(error)) {
          track("cancelled", "outdated_native")
          onUnsupportedRef.current()
          return
        }
        const parsed = parseTauriCommandError(error)
        track("error", parsed.code ?? "open_failed")
        setSettled({
          key: requestKey,
          state: { status: "error", session: null, errorMessage: formatTauriCommandError(error) },
        })
      },
    )
    return () => {
      cancelled = true
      if (activeSessionId) closeLocal(activeSessionId)
      activeSessionId = null
    }
  }, [enabled, requestKey, targetUrl])

  return !enabled ? IDLE_LOCAL : settled?.key === requestKey ? settled.state : LOADING_LOCAL
}
