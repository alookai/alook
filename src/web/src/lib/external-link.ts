"use client"

import {
  community_shell_link_open_failed,
} from "#paraglide/messages/community_shell_link_open_failed"
import { isTauri } from "@alook/shared/mode"
import {
  isPreviewRoutePath,
  isSafeRedirectPath,
  normalizeRedirectPathname,
} from "@alook/shared/safe-redirect"
import { toast } from "sonner"
import { isCommunityRoutePath } from "@/lib/native-app-routes"

export const EXTERNAL_LINK_OPEN_ERROR = "Couldn't open link in your browser"

export function getExternalLinkOpenError(): string {
  return community_shell_link_open_failed()
}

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

function isFirstPartyHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "")
  return host === "alook.ai"
    || host.endsWith(".alook.ai")
    || host === "localhost"
    || host.endsWith(".localhost")
    || host === "127.0.0.1"
    || host === "[::1]"
}

function isBlockedFirstPartyPreviewUrl(url: URL): boolean {
  if (!isFirstPartyHost(url.hostname)) return false
  const pathname = normalizeRedirectPathname(url.pathname)
  if (pathname === null || isPreviewRoutePath(pathname)) return true
  if (
    pathname.startsWith("/api/community/")
    && url.searchParams.get("preview")?.toLowerCase() === "html"
  ) {
    return true
  }
  return false
}

function isSafeRelativeMessageLinkHref(href: string | undefined): href is string {
  if (!href) return false
  const trimmed = href.trim()
  if (!trimmed || !isSafeRedirectPath(trimmed)) return false
  const pathname = normalizeRedirectPathname(trimmed)
  return pathname !== null && isCommunityRoutePath(pathname) && !isPreviewRoutePath(pathname)
}

function isBlockedMessageNavigationHref(href: string | undefined): boolean {
  if (!href) return false
  const trimmed = href.trim()
  if (!trimmed || CONTROL_CHARACTERS.test(trimmed)) return false
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\") || trimmed.startsWith("\\\\")) {
    return true
  }
  if (
    trimmed.startsWith("/")
    || trimmed.startsWith("./")
    || trimmed.startsWith("../")
    || trimmed.startsWith("?")
  ) {
    return !isSafeRelativeMessageLinkHref(trimmed)
  }
  try {
    const url = new URL(trimmed)
    if (url.protocol === "http:" || url.protocol === "https:") {
      return isBlockedFirstPartyPreviewUrl(url)
    }
    return false
  } catch {
    return false
  }
}

export function isAllowedExternalLinkUrl(href: string | undefined): href is string {
  if (!href || CONTROL_CHARACTERS.test(href)) return false
  try {
    const url = new URL(href)
    if (url.protocol === "http:" || url.protocol === "https:") {
      return !isBlockedFirstPartyPreviewUrl(url)
    }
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

export function sanitizeMessageLinkHref(href: string | undefined): string | undefined {
  if (!href) return undefined
  const trimmed = href.trim()
  if (!trimmed) return undefined
  if (isAllowedExternalLinkUrl(trimmed)) return trimmed
  if (isSafeRelativeMessageLinkHref(trimmed)) return trimmed
  return undefined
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
  const onError = options.onError ?? (() => toast.error(getExternalLinkOpenError()))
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

export type ExternalLinkClickEvent = {
  defaultPrevented: boolean
  preventDefault: () => void
  stopPropagation: () => void
}

export function handleMessageExternalLinkClick(
  event: ExternalLinkClickEvent,
  href: string | undefined,
  options: {
    tauri?: boolean
    openUrl?: ExternalOpenUrl | null
    onError?: () => void
  } = {},
): Promise<void> | null {
  if (event.defaultPrevented) return null
  if (isBlockedMessageNavigationHref(href)) {
    event.preventDefault()
    event.stopPropagation()
    return null
  }
  const tauri = options.tauri ?? isTauri()
  if (!tauri || !isAllowedExternalLinkUrl(href)) return null

  event.preventDefault()
  event.stopPropagation()
  return openExternalLink(href, { tauri: true, openUrl: options.openUrl, onError: options.onError })
}
