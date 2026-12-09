"use client"

import { isTauri } from "@alook/shared/mode"
import { toast } from "sonner"

export const EXTERNAL_LINK_OPEN_ERROR = "Couldn't open link in your browser"

export type ExternalOpenUrl = (url: string) => Promise<void>
export type ExternalOpenWindow = (url: string, target: string, features: string) => Window | null

type TauriOpenerWindow = Window & {
  __TAURI__?: {
    opener?: {
      openUrl?: ExternalOpenUrl
    }
  }
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
const SAFE_TEL_URL = /^tel:[0-9+().\-\s,;ext=#*]+$/i

export function isAllowedExternalLinkUrl(href: string | undefined): href is string {
  if (!href || CONTROL_CHARACTERS.test(href)) return false
  try {
    const url = new URL(href)
    if (url.protocol === "http:" || url.protocol === "https:") return true
    if (url.protocol === "mailto:") {
      return url.pathname.trim().length > 0
    }
    if (url.protocol === "tel:") {
      return SAFE_TEL_URL.test(href) && /\d/.test(url.pathname)
    }
    return false
  } catch {
    return false
  }
}

export function readTauriOpenUrl(): ExternalOpenUrl | null {
  if (typeof window === "undefined") return null
  const openUrl = (window as TauriOpenerWindow).__TAURI__?.opener?.openUrl
  return openUrl ? (url) => openUrl(url) : null
}

export function openExternalLink(
  href: string | undefined,
  options: {
    tauri?: boolean
    openUrl?: ExternalOpenUrl | null
    openWindow?: ExternalOpenWindow | null
    onError?: () => void
  } = {},
): Promise<void> {
  const onError = options.onError ?? (() => toast.error(EXTERNAL_LINK_OPEN_ERROR))
  if (!isAllowedExternalLinkUrl(href)) {
    onError()
    return Promise.resolve()
  }

  const tauri = options.tauri ?? isTauri()
  if (tauri) {
    const openUrl = options.openUrl === undefined ? readTauriOpenUrl() : options.openUrl
    if (!openUrl) {
      onError()
      return Promise.resolve()
    }
    try {
      return Promise.resolve(openUrl(href)).catch(() => {
        onError()
      })
    } catch {
      onError()
      return Promise.resolve()
    }
  }

  const openWindow = options.openWindow === undefined
    ? typeof window === "undefined"
      ? null
      : window.open.bind(window)
    : options.openWindow
  if (!openWindow) {
    onError()
    return Promise.resolve()
  }
  try {
    // Browsers may return null for a successful `noopener` open because the
    // opener is deliberately severed, so only a missing/throwing API is a
    // reliable failure signal here.
    openWindow(href, "_blank", "noopener,noreferrer")
  } catch {
    onError()
  }
  return Promise.resolve()
}
