"use client"

import { common_action_copy } from "#paraglide/messages/common_action_copy"
import { community_messages_lightbox_save_photo } from "#paraglide/messages/community_messages_lightbox_save_photo"
import { nav_download } from "#paraglide/messages/nav_download"
import { common_action_share } from "#paraglide/messages/common_action_share"
import { community_messages_action_open } from "#paraglide/messages/community_messages_action_open"
import {
  community_messages_attachment_actions_aria,
} from "#paraglide/messages/community_messages_attachment_actions_aria"
import { community_messages_memes_save } from "#paraglide/messages/community_messages_memes_save"
import { community_messages_memes_saved } from "#paraglide/messages/community_messages_memes_saved"
import { useState, type ReactElement } from "react"
import { flushSync } from "react-dom"
import { FolderOpen } from "lucide-react"
import { Check, Copy, Download, Heart, ImageDown, Share2 } from "@/components/icons/lucide"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  isKeyboardContextMenu,
  isSecondaryContextPointer,
} from "@/components/ui/context-menu"

export function isAttachmentContextMenuTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('[data-attachment-context-menu="true"]') !== null
}

export function AttachmentContextMenu({
  attachmentName,
  trigger,
  onOpen,
  onDownload,
  downloading,
  downloadLabel = nav_download(),
  onCopyImage,
  copyingImage,
  onSaveToPhotos,
  savingToPhotos,
  saveToPhotosLabel = community_messages_lightbox_save_photo(),
  onShare,
  sharing,
  onSaveToMemes,
  savedToMemes,
  savingToMemes,
  allowTouchMenu = false,
  disabled,
}: {
  attachmentName: string
  trigger: ReactElement
  onOpen?: () => void
  onDownload?: () => void
  downloading?: boolean
  downloadLabel?: string
  onCopyImage?: () => void
  copyingImage?: boolean
  onSaveToPhotos?: () => void
  savingToPhotos?: boolean
  saveToPhotosLabel?: string
  onShare?: () => void
  sharing?: boolean
  onSaveToMemes?: () => void
  savedToMemes?: boolean
  savingToMemes?: boolean
  allowTouchMenu?: boolean
  disabled?: boolean
}) {
  const [touchInput, setTouchInput] = useState(false)
  const hasPrimaryActions = Boolean(onDownload || onSaveToPhotos || onCopyImage || onShare)
  if (!hasPrimaryActions && !onSaveToMemes) return trigger
  const menuDisabled = disabled || (!allowTouchMenu && touchInput)

  return (
    <ContextMenu disabled={menuDisabled}>
      <ContextMenuTrigger
        render={trigger}
        data-attachment-context-menu={menuDisabled ? undefined : "true"}
        className={allowTouchMenu ? "select-none" : "select-text"}
        style={{ WebkitTouchCallout: allowTouchMenu ? "none" : "default" }}
        onPointerDownCapture={(event) => {
          if (event.pointerType) setTouchInput(event.pointerType !== "mouse")
        }}
        onTouchStart={(event) => {
          setTouchInput(true)
          if (!allowTouchMenu) event.preventBaseUIHandler()
        }}
        onContextMenu={(event) => {
          const input = event.nativeEvent
          const touch = "pointerType" in input && (input.pointerType === "touch" || input.pointerType === "pen")
          if (
            !(event.target instanceof Node)
            || !event.currentTarget.contains(event.target)
            || (!allowTouchMenu && (touch || !isSecondaryContextPointer(input)))
          ) {
            event.preventBaseUIHandler()
          }
        }}
        onKeyDown={(event) => {
          if (!isKeyboardContextMenu(event.nativeEvent)) return
          if (disabled || !(event.target instanceof Node) || !event.currentTarget.contains(event.target)) {
            event.preventDefault()
            return
          }
          event.stopPropagation()
          // The shared trigger dispatches the keyboard context event immediately.
          if (touchInput) flushSync(() => setTouchInput(false))
        }}
      />
      {!menuDisabled && (
        <ContextMenuContent aria-label={community_messages_attachment_actions_aria({ name: attachmentName })}>
        {!allowTouchMenu && hasPrimaryActions && (
          <ContextMenuItem disabled={!onOpen} onClick={onOpen}>
            <FolderOpen aria-hidden className="size-4" />
            {community_messages_action_open()}
          </ContextMenuItem>
        )}
        {onCopyImage && (
          <ContextMenuItem disabled={copyingImage} onClick={onCopyImage}>
            <Copy aria-hidden className="size-4" />
            {common_action_copy()}
          </ContextMenuItem>
        )}
        {onSaveToPhotos && (
          <ContextMenuItem disabled={savingToPhotos} onClick={onSaveToPhotos}>
            <ImageDown aria-hidden className="size-4" />
            {saveToPhotosLabel}
          </ContextMenuItem>
        )}
        {onDownload && (
          <ContextMenuItem disabled={downloading} onClick={onDownload}>
            <Download aria-hidden className="size-4" />
            {downloadLabel}
          </ContextMenuItem>
        )}
        {onShare && (
          <ContextMenuItem disabled={sharing} onClick={onShare}>
            <Share2 aria-hidden className="size-4" />
            {common_action_share()}
          </ContextMenuItem>
        )}
        {onSaveToMemes && (
          <ContextMenuItem disabled={savingToMemes || savedToMemes} onClick={onSaveToMemes}>
            {savedToMemes ? <Check aria-hidden className="size-4" /> : <Heart aria-hidden className="size-4" />}
            <span>{savedToMemes ? community_messages_memes_saved() : community_messages_memes_save()}</span>
          </ContextMenuItem>
        )}
      </ContextMenuContent>
      )}
    </ContextMenu>
  )
}
