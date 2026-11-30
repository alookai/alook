"use client"

import { useCallback, useEffect, useState, type RefObject } from "react"
import {
  buildOpenArtifactHostHello,
  parseTrustedShellMessage,
  type OpenArtifactSavedState,
  type OpenArtifactThemeScheme,
} from "@/lib/community/open-artifact-policy"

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
    frameRef.current?.contentWindow?.postMessage(
      buildOpenArtifactHostHello(scheme),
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
  }, [open, postHostHello, shellHelloReceived, themeScheme, verifiedOrigin])

  return {
    shellReady,
    savedState,
  }
}
