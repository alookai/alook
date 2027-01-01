"use client"

import {
  community_messages_markdown_copy_link_error,
} from "#paraglide/messages/community_messages_markdown_copy_link_error"
import { tools_shell_copied_sr } from "#paraglide/messages/tools_shell_copied_sr"
import { errors_lazy_target_local_preview } from "#paraglide/messages/errors_lazy_target_local_preview"
import type { ComponentPropsWithoutRef } from "react"
import { isDesktop, isTauri } from "@alook/shared/mode"
import { toast } from "sonner"
import { useOpenDesktopPane, type DesktopPaneContent } from "@/contexts/community/desktop-pane-context"
import { copyTextToClipboard } from "@/lib/clipboard"
import { triggerMobileHaptic } from "@/lib/mobile-haptics"
import { formatLocalPreviewLabel, parseLocalPreviewUrl } from "@/lib/community/media/local-preview-url"
import {
  EXTERNAL_LINK_OPEN_ERROR,
  handleMessageExternalLinkClick,
  isAllowedExternalLinkUrl,
  openExternalLink,
  sanitizeMessageLinkHref,
  type ExternalLinkClickEvent,
  type ExternalOpenUrl as OpenUrl,
  type ExternalOpenWindow as OpenWindow,
} from "@/lib/external-link"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { useMessageBlockActions } from "./message-block-action-bar"

const LazyLocalhostSidepanelPane = createPreloadableLazy(
  () => import("../media/localhost-sidepanel-pane").then((m) => m.LocalhostSidepanelPane),
  undefined,
  { stage: "local preview", displayLabel: errors_lazy_target_local_preview },
).Component

export const MESSAGE_EXTERNAL_LINK_ERROR = EXTERNAL_LINK_OPEN_ERROR
export const getMessageExternalLinkCopyError = () => community_messages_markdown_copy_link_error()
export const getMessageExternalLinkCopySuccess = () => tools_shell_copied_sr()

export type MessageExternalLinkTarget = {
  href: string
}

export { handleMessageExternalLinkClick }

type WriteText = (text: string) => Promise<void>
type MessageLinkClickEvent = ExternalLinkClickEvent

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
  const onSuccess = options.onSuccess ?? (() => toast(getMessageExternalLinkCopySuccess()))
  const onError = options.onError ?? (() => toast.error(getMessageExternalLinkCopyError()))
  const writeText = options.writeText === undefined ? copyTextToClipboard : options.writeText

  if (!isAllowedExternalLinkUrl(target.href) || !writeText) {
    onError()
    return false
  }

  try {
    await writeText(target.href)
    triggerMobileHaptic("success")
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

export function tryOpenLocalPreviewLink(
  event: MessageLinkClickEvent,
  href: string | undefined,
  options: {
    openPane: ((content: DesktopPaneContent) => void) | null
    sourceMessageId?: string | null
    sourceMessageSeq?: number | null
    sourceChannelId?: string | null
    tauri?: boolean
    desktop?: boolean
  },
): boolean {
  if (
    event.defaultPrevented || !options.openPane
    || !(options.tauri ?? isTauri()) || !(options.desktop ?? isDesktop())
  ) return false
  const targetUrl = parseLocalPreviewUrl(href)
  if (!targetUrl) return false
  event.preventDefault()
  event.stopPropagation()
  options.openPane({
    key: `page:local:${targetUrl}`,
    title: formatLocalPreviewLabel(targetUrl),
    icon: "html",
    body: (close) => (
      <LazyLocalhostSidepanelPane
        targetUrl={targetUrl} sourceMessageId={options.sourceMessageId ?? null}
        sourceMessageSeq={options.sourceMessageSeq ?? null}
        sourceChannelId={options.sourceChannelId ?? null} onClose={close}
      />
    ),
  })
  return true
}

export function MessageExternalLink({
  href,
  onClick,
  children,
  ...props
}: ComponentPropsWithoutRef<"a">) {
  const openPane = useOpenDesktopPane()
  const { messageId, messageSeq, channelId } = useMessageBlockActions()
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
        const sourceChannelId = channelId
          ?? event.currentTarget.closest<HTMLElement>("[data-channel-id]")?.getAttribute("data-channel-id") ?? null
        if (tryOpenLocalPreviewLink(event, safeHref, {
          openPane, sourceMessageId: messageId ?? null, sourceMessageSeq: messageSeq ?? null, sourceChannelId,
        })) return
        void handleMessageExternalLinkClick(event, safeHref)
      }}
    >
      {children}
    </a>
  )
}
