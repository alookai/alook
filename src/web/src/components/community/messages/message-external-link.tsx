"use client"

import { createContext, useContext, useState, type ComponentPropsWithoutRef, type MouseEvent } from "react"
import { isTauri } from "@alook/shared"
import { toast } from "sonner"
import { Copy, ExternalLink, Shield } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { matchPlatformLink } from "@/lib/community/platform-link"

export const MESSAGE_EXTERNAL_LINK_ERROR = "Couldn't open link in your browser"
export const MESSAGE_EXTERNAL_LINK_COPY_ERROR = "Couldn't copy link"
export const MESSAGE_EXTERNAL_LINK_COPY_SUCCESS = "Copied to clipboard"

export type MessageExternalLinkTarget = {
  href: string
}

type OpenUrl = (url: string) => Promise<void>
type OpenWindow = (url: string, target: string, features: string) => Window | null
type WriteText = (text: string) => Promise<void>
type MessageLinkClickEvent = Pick<
  MouseEvent<HTMLAnchorElement>,
  "defaultPrevented" | "preventDefault" | "stopPropagation"
>

type TauriOpenerWindow = Window & {
  __TAURI__?: {
    opener?: {
      openUrl?: OpenUrl
    }
  }
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
const SAFE_TEL_URL = /^tel:[0-9+().\-\s,;ext=#*]+$/i

function isAllowedExternalLinkUrl(href: string | undefined): href is string {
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

export function messageExternalLinkTargetFromEventTarget(
  target: EventTarget | null,
): MessageExternalLinkTarget | null {
  const anchor = (target as { closest?: (selector: string) => unknown } | null)
    ?.closest?.("a[data-message-external-link]") as {
      href?: unknown
      getAttribute?: (name: string) => string | null
    } | null | undefined
  const authoredHref = anchor?.getAttribute?.("href") ?? undefined
  const href = anchor?.href
  return isAllowedExternalLinkUrl(authoredHref) && typeof href === "string" && isAllowedExternalLinkUrl(href)
    ? { href }
    : null
}

function readTauriOpenUrl(): OpenUrl | null {
  if (typeof window === "undefined") return null
  const openUrl = (window as TauriOpenerWindow).__TAURI__?.opener?.openUrl
  return openUrl ? (url) => openUrl(url) : null
}

export async function copyMessageExternalLink(
  target: MessageExternalLinkTarget,
  options: {
    writeText?: WriteText | null
    onSuccess?: () => void
    onError?: () => void
  } = {},
): Promise<boolean> {
  const onSuccess = options.onSuccess ?? (() => toast(MESSAGE_EXTERNAL_LINK_COPY_SUCCESS))
  const onError = options.onError ?? (() => toast.error(MESSAGE_EXTERNAL_LINK_COPY_ERROR))
  const writeText = options.writeText === undefined
    ? typeof navigator === "undefined"
      ? null
      : navigator.clipboard?.writeText.bind(navigator.clipboard) ?? null
    : options.writeText

  if (!isAllowedExternalLinkUrl(target.href) || !writeText) {
    onError()
    return false
  }

  try {
    await writeText(target.href)
    onSuccess()
    return true
  } catch {
    onError()
    return false
  }
}

export function openMessageExternalLink(
  target: MessageExternalLinkTarget,
  options: {
    tauri?: boolean
    openUrl?: OpenUrl | null
    openWindow?: OpenWindow | null
    onError?: () => void
  } = {},
): Promise<void> {
  const onError = options.onError ?? (() => toast.error(MESSAGE_EXTERNAL_LINK_ERROR))
  if (!isAllowedExternalLinkUrl(target.href)) {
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
      return Promise.resolve(openUrl(target.href)).catch(() => {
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
    openWindow(target.href, "_blank", "noopener,noreferrer")
  } catch {
    onError()
  }
  return Promise.resolve()
}

export function handleMessageExternalLinkClick(
  event: MessageLinkClickEvent,
  href: string | undefined,
  options: {
    tauri?: boolean
    openUrl?: OpenUrl | null
    onError?: () => void
  } = {},
): Promise<void> | null {
  const tauri = options.tauri ?? isTauri()
  if (!tauri || event.defaultPrevented || !isAllowedExternalLinkUrl(href)) return null

  event.preventDefault()
  event.stopPropagation()
  return openMessageExternalLink(
    { href },
    { tauri: true, openUrl: options.openUrl, onError: options.onError },
  )
}

export const BotLinkSafetyContext = createContext(false)

export function shouldConfirmBotExternalLink(href: string | undefined): href is string {
  if (!isAllowedExternalLinkUrl(href)) return false
  try {
    const url = new URL(href)
    if (url.protocol !== "http:" && url.protocol !== "https:") return false
    if (matchPlatformLink(href)?.kind === "alook") return false
    return true
  } catch {
    return false
  }
}

function BotExternalLinkConfirmDialog({
  href,
  onOpenChange,
}: {
  href: string
  onOpenChange: (open: boolean) => void
}) {
  const host = (() => {
    try {
      return new URL(href).host
    } catch {
      return href
    }
  })()

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Shield className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>Open external link?</span>
          </DialogTitle>
          <DialogDescription>
            This link was shared by a bot and points to <span className="font-medium text-foreground">{host}</span>. Verify the destination before opening.
          </DialogDescription>
        </DialogHeader>
        <ScrollArea
          className="max-h-28 rounded-md border border-border bg-muted/50"
          viewportClassName="max-h-28"
        >
          <div className="px-3 py-2 font-mono text-xs break-all text-foreground select-all">
            {href}
          </div>
        </ScrollArea>
        <DialogFooter className="gap-2 sm:justify-between">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="gap-1.5"
            onClick={() => void copyMessageExternalLink({ href })}
          >
            <Copy className="size-3.5" aria-hidden="true" />
            <span>Copy link</span>
          </Button>
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              className="gap-1.5"
              onClick={() => {
                onOpenChange(false)
                void openMessageExternalLink({ href })
              }}
            >
              <ExternalLink className="size-3.5" aria-hidden="true" />
              <span>Open link</span>
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function MessageExternalLink({
  href,
  onClick,
  children,
  ...props
}: ComponentPropsWithoutRef<"a">) {
  const botLinkSafety = useContext(BotLinkSafetyContext)
  const [pendingHref, setPendingHref] = useState<string | null>(null)
  return (
    <>
      <a
        {...props}
        href={href}
        data-message-external-link
        onClick={(event) => {
          onClick?.(event)
          if (!event.defaultPrevented && botLinkSafety && shouldConfirmBotExternalLink(href)) {
            event.preventDefault()
            event.stopPropagation()
            setPendingHref(href)
            return
          }
          void handleMessageExternalLinkClick(event, href)
        }}
      >
        {children}
      </a>
      {pendingHref !== null && (
        <BotExternalLinkConfirmDialog
          href={pendingHref}
          onOpenChange={(open) => { if (!open) setPendingHref(null) }}
        />
      )}
    </>
  )
}
