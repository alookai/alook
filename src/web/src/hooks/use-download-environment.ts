"use client"

import { useEffect } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import {
  detectDownloadEnvironmentFromUserAgent,
  downloadArchitecture,
  downloadPlatformFromOS,
  UNKNOWN_DOWNLOAD_ENVIRONMENT,
  type DownloadEnvironment,
} from "@/lib/download-platforms"

type ClientHints = {
  platform: string
  getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string; bitness?: string }>
}

export function useDownloadEnvironment(
  initialEnvironment?: DownloadEnvironment,
  enabled = true,
): DownloadEnvironment {
  const [environment, setEnvironment] = useAtom(
    useCreateAtom(initialEnvironment ?? UNKNOWN_DOWNLOAD_ENVIRONMENT),
  )

  useEffect(() => {
    if (!enabled) return
    let current = true
    const baseEnvironment = initialEnvironment ?? detectDownloadEnvironmentFromUserAgent(navigator.userAgent)
    const hints = (navigator as Navigator & { userAgentData?: ClientHints }).userAgentData
    const hintedPlatform = downloadPlatformFromOS(hints?.platform)
    const platform = baseEnvironment.platform === "macos" && navigator.maxTouchPoints > 1
      ? "ios"
      : hintedPlatform === "unknown"
        ? baseEnvironment.platform
        : hintedPlatform
    const fallback: DownloadEnvironment = {
      platform,
      architecture: platform === baseEnvironment.platform ? baseEnvironment.architecture : "unknown",
    }
    setEnvironment(fallback)
    if (hints?.getHighEntropyValues) {
      void hints
        .getHighEntropyValues(["architecture", "bitness"])
        .then((values) => {
          if (current) {
            setEnvironment({
              platform,
              architecture: values.architecture
                ? downloadArchitecture(values.architecture, values.bitness)
                : fallback.architecture,
            })
          }
        })
        .catch(() => {})
    }
    return () => {
      current = false
    }
  }, [enabled, initialEnvironment, setEnvironment])

  return environment
}
