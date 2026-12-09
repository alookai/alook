"use client"

import { useCallback, useEffect, useRef, useState, type RefObject } from "react"
import {
  buildOpenArtifactHostHello,
  parseTrustedShellMessage,
  type OpenArtifactSavedState,
  type OpenArtifactThemeScheme,
} from "@/lib/community/media/open-artifact-policy"
import { readComputedEmbedTheme } from "@/lib/theme/embed-theme"
import { THEME_PACK_CHANGE_EVENT } from "@/lib/theme/registry"
import { openExternalLink } from "@/lib/external-link"

const DEFAULT_SHELL_READY_FALLBACK_MS = 12_000

type BridgeState = {
  sessionKey: string | null
  shellReady: boolean
  shellHelloReceived: boolean
  savedState: OpenArtifactSavedState | null
  bootstrapError: string | null
  fallbackRevealed: boolean
}

const EMPTY_BRIDGE_STATE: Omit<BridgeState, "sessionKey"> = {
  shellReady: false,
  shellHelloReceived: false,
  savedState: null,
  bootstrapError: null,
  fallbackRevealed: false,
}

export function useOpenArtifactShellBridge({
  frameRef,
  open,
  verifiedOrigin,
  resetKey,
  themeScheme,
  themeRevisionKey,
  fallbackRevealMs = DEFAULT_SHELL_READY_FALLBACK_MS,
  onConfirmClose,
  onLeaveLosesWorkChange,
}: {
  frameRef: RefObject<HTMLIFrameElement | null>
  open: boolean
  verifiedOrigin: string | null
  resetKey?: string | null
  themeScheme: OpenArtifactThemeScheme
  themeRevisionKey?: string
  fallbackRevealMs?: number
  onConfirmClose: () => void
  onLeaveLosesWorkChange: (value: boolean) => void
}) {
  const sessionKey = open && verifiedOrigin ? `${verifiedOrigin}::${resetKey ?? ""}` : null
  const [state, setState] = useState<BridgeState>({
    sessionKey,
    ...EMPTY_BRIDGE_STATE,
  })
  const themeSchemeRef = useRef(themeScheme)
  const lastHelloRef = useRef<{ sessionKey: string; scheme: OpenArtifactThemeScheme; revisionKey?: string } | null>(null)

  useEffect(() => {
    themeSchemeRef.current = themeScheme
  }, [themeScheme])

  const active = state.sessionKey === sessionKey ? state : EMPTY_BRIDGE_STATE

  const updateSessionState = useCallback((
    targetSessionKey: string,
    patch: (current: Omit<BridgeState, "sessionKey">) => Partial<Omit<BridgeState, "sessionKey">>,
  ) => {
    setState((current) => {
      const base = current.sessionKey === targetSessionKey ? current : EMPTY_BRIDGE_STATE
      return {
        sessionKey: targetSessionKey,
        shellReady: base.shellReady,
        shellHelloReceived: base.shellHelloReceived,
        savedState: base.savedState,
        bootstrapError: base.bootstrapError,
        fallbackRevealed: base.fallbackRevealed,
        ...patch(base),
      }
    })
  }, [])

  const postHostHello = useCallback((origin: string, scheme: OpenArtifactThemeScheme, targetSessionKey?: string) => {
    const frame = frameRef.current
    if (!frame?.contentWindow) return
    const embed = readComputedEmbedTheme(frame, scheme === "dark")
    if (targetSessionKey) {
      lastHelloRef.current = { sessionKey: targetSessionKey, scheme, revisionKey: themeRevisionKey }
    }
    frame.contentWindow.postMessage(
      buildOpenArtifactHostHello(scheme, {
        packId: embed.themeId,
        variables: embed.variables,
      }),
      origin,
    )
  }, [frameRef, themeRevisionKey])

  useEffect(() => {
    if (!open || !verifiedOrigin || !sessionKey) return
    const onMessage = (event: MessageEvent<unknown>) => {
      const parsed = parseTrustedShellMessage(
        event,
        verifiedOrigin,
        frameRef.current?.contentWindow ?? null,
      )
      if (!parsed) return
      switch (parsed.openArtifact) {
        case "shell_hello":
          updateSessionState(sessionKey, () => ({
            shellHelloReceived: true,
            bootstrapError: null,
          }))
          postHostHello(verifiedOrigin, themeSchemeRef.current, sessionKey)
          break
        case "shell_ready":
          updateSessionState(sessionKey, () => ({
            shellReady: true,
            bootstrapError: null,
          }))
          break
        case "bootstrap_error":
          updateSessionState(sessionKey, () => ({
            bootstrapError: parsed.message,
          }))
          break
        case "saved":
          updateSessionState(sessionKey, () => ({
            savedState: parsed.state,
          }))
          onLeaveLosesWorkChange(parsed.leaveLosesWork)
          break
        case "close":
          onConfirmClose()
          break
        case "open_external":
          void openExternalLink(parsed.url)
          break
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [
    frameRef,
    onConfirmClose,
    onLeaveLosesWorkChange,
    open,
    postHostHello,
    sessionKey,
    updateSessionState,
    verifiedOrigin,
  ])

  useEffect(() => {
    if (!open || !verifiedOrigin || !sessionKey || active.shellReady || active.bootstrapError) return
    const timer = window.setTimeout(() => {
      updateSessionState(sessionKey, () => ({ fallbackRevealed: true }))
    }, fallbackRevealMs)
    return () => window.clearTimeout(timer)
  }, [
    active.bootstrapError,
    active.shellReady,
    fallbackRevealMs,
    open,
    sessionKey,
    updateSessionState,
    verifiedOrigin,
  ])

  useEffect(() => {
    if (!open || !verifiedOrigin || !sessionKey || !active.shellHelloReceived) return
    const last = lastHelloRef.current
    if (!last || last.sessionKey !== sessionKey || last.scheme !== themeScheme || last.revisionKey !== themeRevisionKey) {
      postHostHello(verifiedOrigin, themeScheme, sessionKey)
    }
    const onPackChange = () => postHostHello(verifiedOrigin, themeScheme, sessionKey)
    window.addEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
    return () => window.removeEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
  }, [active.shellHelloReceived, open, postHostHello, sessionKey, themeRevisionKey, themeScheme, verifiedOrigin])

  return {
    shellReady: active.shellReady,
    fallbackRevealed: active.fallbackRevealed,
    savedState: active.savedState,
    bootstrapError: active.bootstrapError,
  }
}
