import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { HTML_PREVIEW_THEME_VARIABLES } from "@/lib/community/media/html-preview-policy"
import {
  parseHtmlPreviewSelectionPayload,
  type IframeSelectionReport,
} from "@/lib/community/messages/message-selection-quote"
import { readComputedEmbedTheme } from "@/lib/theme/embed-theme"
import { THEME_PACK_CHANGE_EVENT, type ThemePackId } from "@/lib/theme/registry"
import {
  isThemeViewTransitionActive,
  onThemeViewTransitionSettled,
} from "@/lib/theme/registry-core"
import type { HtmlPreviewScrollMetrics } from "./use-html-preview-viewport"

const THEME_REVEAL_FALLBACK_MS = 280
const WARM_LOADING_SPINNER_DELAY_MS = 300
const SANDBOX_SHELL_TIMEOUT_MS = 3_000
const SANDBOX_SHELL_POST_LOAD_TIMEOUT_MS = 600

type FrameMessageListener = (event: MessageEvent<unknown>) => void
const htmlPreviewMessageListeners = new Set<FrameMessageListener>()

function dispatchHtmlPreviewMessage(event: MessageEvent<unknown>) {
  if (
    event.origin !== "null"
    || typeof event.data !== "object"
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
}: {
  mounted: boolean
  frameUrl?: string | null
  frameRef: RefObject<HTMLIFrameElement | null>
  resolvedTheme: string | undefined
  themeRevisionKey?: string
  fontSheet: string | undefined
  warm?: boolean
  sandboxMode?: boolean
  renderHtml?: string | null
  onSandboxUnavailable?: () => void
  recordHeight: (height: number, naturalHeight?: number) => void
  reportScrollMetrics: (metrics: HtmlPreviewScrollMetrics) => void
  onReady?: () => void
  onError?: () => void
  onSelectionChange?: (report: IframeSelectionReport) => void
  onSelectionClear?: (frame: HTMLIFrameElement) => void
}) {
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
  const sentFontSheetRef = useRef<string | undefined>(undefined)
  const warmOnLoadRef = useRef(warmOnLoad)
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
  ])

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
    latestRef.current.onSandboxUnavailable?.()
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
    const timeout = setTimeout(() => {
      if (!readyRef.current) {
        timedOut = true
        clearWarmSpinnerTimer()
        clearRevealFallback()
        clearHostedSelection()
        latestRef.current.onError?.()
        setBridgeState((prev) => (prev.attempt === attempt ? { ...prev, status: "error" } : prev))
      }
    }, 15_000)
    const unsubscribeMessage = subscribeHtmlPreviewMessage((event) => {
      if (timedOut || !frameRef.current?.contentWindow || event.source !== frameRef.current.contentWindow) return
      const data = event.data as Record<string, unknown>
      if (sandboxMode && data.type === "alook-html-shell-ready") {
        clearShellFallbackTimer()
        shellReadyRef.current = true
        trySendRenderHtml()
        return
      }
      if (sandboxMode && data.type === "alook-html-render-error") {
        timedOut = true
        clearTimeout(timeout)
        clearWarmSpinnerTimer()
        clearRevealFallback()
        clearShellFallbackTimer()
        clearHostedSelection()
        latestRef.current.onError?.()
        setBridgeState((prev) => (prev.attempt === attempt ? { ...prev, status: "error" } : prev))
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
        clearTimeout(timeout)
        clearWarmSpinnerTimer()
        clearShellFallbackTimer()
        readyRef.current = true
        shellReadyRef.current = true
        frameListeningRef.current = true
        latestRef.current.onReady?.()
        setBridgeState((prev) => (prev.attempt === attempt ? { ...prev, status: "ready" } : prev))
        postTheme()
        if (!themeAppliedRef.current && revealFallbackTimer === null) {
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
        latestRef.current.recordHeight(data.height, naturalHeight)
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
        latestRef.current.reportScrollMetrics({
          scrollTop: data.scrollTop,
          scrollHeight: data.scrollHeight,
          clientHeight: data.clientHeight,
        })
      }
      if (data.type === "alook-html-selection" && readyRef.current) {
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
      sentFontSheetRef.current = undefined
      clearTimeout(timeout)
      clearWarmSpinnerTimer()
      clearRevealFallback()
      clearShellFallbackTimer()
      clearHostedSelection()
      if (themeFrame) cancelAnimationFrame(themeFrame)
      unsubscribeMessage()
    }
  }, [
    active,
    attempt,
    frameUrl,
    frameRef,
    postTheme,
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
    if (!active || !frameListeningRef.current) return
    let pendingFrame: number | null = null
    let deferredDuringTransition = false
    const schedulePostTheme = () => {
      if (isThemeViewTransitionActive()) {
        deferredDuringTransition = true
        return
      }
      deferredDuringTransition = false
      if (pendingFrame !== null) return
      if (typeof requestAnimationFrame !== "function") {
        postTheme()
        return
      }
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = null
        if (isThemeViewTransitionActive()) {
          deferredDuringTransition = true
          return
        }
        postTheme()
      })
    }
    const unsubscribeSettled = onThemeViewTransitionSettled(() => {
      if (!deferredDuringTransition) return
      deferredDuringTransition = false
      schedulePostTheme()
    })
    if (isThemeViewTransitionActive()) {
      deferredDuringTransition = true
    } else {
      postTheme()
      schedulePostTheme()
    }
    const onPackChange = () => {
      if (isThemeViewTransitionActive()) deferredDuringTransition = true
      else postTheme()
    }
    window.addEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
    return () => {
      unsubscribeSettled()
      if (pendingFrame !== null) cancelAnimationFrame(pendingFrame)
      window.removeEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
    }
  }, [active, resolvedTheme, themeRevisionKey, fontSheet, postTheme])

  const handleFrameLoad = useCallback(() => {
    if (sandboxMode && !shellReadyRef.current && !readyRef.current) {
      frameRef.current?.contentWindow?.postMessage({ type: "alook-html-shell-ping" }, "*")
      clearShellFallbackTimer()
      shellFallbackTimerRef.current = setTimeout(triggerSandboxFallback, SANDBOX_SHELL_POST_LOAD_TIMEOUT_MS)
      return
    }
    if (!themeAppliedRef.current) {
      postTheme()
    }
  }, [clearShellFallbackTimer, frameRef, postTheme, sandboxMode, triggerSandboxFallback])

  const retry = useCallback(() => {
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
