"use client"

import type { ComponentPropsWithoutRef, MouseEvent } from "react"
import { isTauri } from "@alook/shared/mode"
import { toast } from "sonner"
import {
  EXTERNAL_LINK_OPEN_ERROR,
  isAllowedExternalLinkUrl,
  isBlockedMessageNavigationHref,
  openExternalLink,
  sanitizeMessageLinkHref,
  type ExternalOpenUrl as OpenUrl,
  type ExternalOpenWindow as OpenWindow,
} from "@/lib/external-link"

export const MESSAGE_EXTERNAL_LINK_ERROR = EXTERNAL_LINK_OPEN_ERROR
export const MESSAGE_EXTERNAL_LINK_COPY_ERROR = "Couldn't copy link"
export const MESSAGE_EXTERNAL_LINK_COPY_SUCCESS = "Copied to clipboard"

export type MessageExternalLinkTarget = {
  href: string
}

type WriteText = (text: string) => Promise<void>
type MessageLinkClickEvent = Pick<
  MouseEvent<HTMLAnchorElement>,
  "defaultPrevented" | "preventDefault" | "stopPropagation"
>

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
  return openExternalLink(target.href, options)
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
  return openMessageExternalLink(
    { href },
    { tauri: true, openUrl: options.openUrl, onError: options.onError },
  )
}

export function MessageExternalLink({
  href,
  onClick,
  children,
  ...props
}: ComponentPropsWithoutRef<"a">) {
  const safeHref = sanitizeMessageLinkHref(href)
  if (!safeHref) {
    return (
      <span
        className={props.className}
        title={props.title}
        aria-label={props["aria-label"]}
        data-message-blocked-link="true"
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
        }}
      >
        {children}
      </span>
    )
  }
  return (
    <a
      {...props}
      href={safeHref}
      data-message-external-link
      onClick={(event) => {
        onClick?.(event)
        void handleMessageExternalLinkClick(event, safeHref)
      }}
    >
      {children}
    </a>
  )
}
