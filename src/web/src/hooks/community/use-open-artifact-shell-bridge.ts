"use client"

import { useCallback, useEffect, useState, type RefObject } from "react"
import {
  buildOpenArtifactHostHello,
  parseTrustedShellMessage,
  type OpenArtifactSavedState,
  type OpenArtifactThemeScheme,
} from "@/lib/community/open-artifact-policy"
import { readComputedEmbedTheme } from "@/lib/theme/embed-theme"
import { THEME_PACK_CHANGE_EVENT } from "@/lib/theme/registry"

export function useOpenArtifactShellBridge({
  frameRef,
  open,
  verifiedOrigin,
  themeScheme,
  onConfirmClose,
  onLeaveLosesWorkChange,
}: {
  frameRef: RefObject<HTMLIFrameElement | null>
  open: boolean
  verifiedOrigin: string | null
  themeScheme: OpenArtifactThemeScheme
  onConfirmClose: () => void
  onLeaveLosesWorkChange: (value: boolean) => void
}) {
  const [shellReady, setShellReady] = useState(false)
  const [shellHelloReceived, setShellHelloReceived] = useState(false)
  const [savedState, setSavedState] = useState<OpenArtifactSavedState | null>(null)

  const postHostHello = useCallback((origin: string, scheme: OpenArtifactThemeScheme) => {
    const frame = frameRef.current
    if (!frame?.contentWindow) return
    const embed = readComputedEmbedTheme(frame, scheme === "dark")
    frame.contentWindow.postMessage(
      buildOpenArtifactHostHello(scheme, {
        packId: embed.themeId,
        variables: embed.variables,
      }),
      origin,
    )
  }, [frameRef])

  useEffect(() => {
    if (!open || !verifiedOrigin) return
    const onMessage = (event: MessageEvent<unknown>) => {
      const parsed = parseTrustedShellMessage(
        event,
        verifiedOrigin,
        frameRef.current?.contentWindow ?? null,
      )
      if (!parsed) return
      switch (parsed.openArtifact) {
        case "shell_hello":
          setShellHelloReceived(true)
          postHostHello(verifiedOrigin, themeScheme)
          break
        case "shell_ready":
          setShellReady(true)
          break
        case "saved":
          setSavedState(parsed.state)
          onLeaveLosesWorkChange(parsed.leaveLosesWork)
          break
        case "close":
          onConfirmClose()
          break
        case "open_external":
          window.open(parsed.url, "_blank", "noopener,noreferrer")
          break
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [frameRef, onConfirmClose, onLeaveLosesWorkChange, open, postHostHello, themeScheme, verifiedOrigin])

  useEffect(() => {
    if (!open || !verifiedOrigin || !shellHelloReceived) return
    postHostHello(verifiedOrigin, themeScheme)
    const onPackChange = () => postHostHello(verifiedOrigin, themeScheme)
    window.addEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
    return () => window.removeEventListener(THEME_PACK_CHANGE_EVENT, onPackChange)
  }, [open, postHostHello, shellHelloReceived, themeScheme, verifiedOrigin])

  return {
    shellReady,
    savedState,
  }
}
