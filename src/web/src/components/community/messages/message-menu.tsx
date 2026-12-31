import { community_messages_action_reply } from "#paraglide/messages/community_messages_action_reply"
import {
  community_messages_action_select_messages,
} from "#paraglide/messages/community_messages_action_select_messages"
import { community_messages_menu_add_reaction } from "#paraglide/messages/community_messages_menu_add_reaction"
import { community_messages_menu_copy_link } from "#paraglide/messages/community_messages_menu_copy_link"
import { community_messages_menu_copy_text } from "#paraglide/messages/community_messages_menu_copy_text"
import { community_messages_menu_create_thread } from "#paraglide/messages/community_messages_menu_create_thread"
import { community_messages_menu_delete_message } from "#paraglide/messages/community_messages_menu_delete_message"
import { community_messages_menu_mark } from "#paraglide/messages/community_messages_menu_mark"
import { community_messages_menu_open_link } from "#paraglide/messages/community_messages_menu_open_link"
import { community_messages_menu_pin_message } from "#paraglide/messages/community_messages_menu_pin_message"
import { community_messages_menu_unmark } from "#paraglide/messages/community_messages_menu_unmark"
import { community_messages_menu_unpin_message } from "#paraglide/messages/community_messages_menu_unpin_message"
import { ExternalLink, Reply, Pin, Share, Trash2 } from "@/components/icons/lucide";
import { ContextMenuItem, ContextMenuSeparator } from "@/components/ui/context-menu"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import type { MessageExternalLinkTarget } from "./markdown/message-external-link"

type Item = { label: string; icon?: typeof Pin; onClick?: () => void; destructive?: boolean }

// Menu design (locked spec, uiux #14 — Gus/Alli, "less is more"): ONE flat list, no
// sections/divider. In the ordinary message-action list, only the HIGH-FREQUENCY
// actions carry an icon (Reply, Share) — there the icon is a navigation anchor
// you scan straight to. The low-frequency
// actions (React / Thread / Pin / Copy) are text only: their labels are
// self-explanatory, so an icon adds no recognition value, just noise. To keep every
// label's left edge aligned, the icon-less rows render an icon-width placeholder in
// the icon slot (see `renderItem` below) rather than shifting flush-left.

// Each item renders only when its handler is provided. A surface that can't drive an
// action (e.g. read-only thread/DM rows that don't wire Pin/Select) simply omits it —
// no dead menu entries. The channel list passes every handler → the full menu.
// Order is UNCHANGED from before the redesign (Gus, uiux #19 — don't hoist the iconic
// actions to the top): the only change is WHICH rows carry an icon, not their order.
export function messageMenuItems(handlers: {
  onAddReaction?: () => void
  onReply?: () => void
  onPin?: () => void
  pinned?: boolean
  onMark?: () => void
  marked?: boolean
  onCreateThread?: () => void
  onCopy?: () => void
  onShare?: () => void
  shareLabel?: string
  onDelete?: () => void
}): Item[] {
  const items: Item[] = []

  if (handlers.onAddReaction) {
    items.push({ label: community_messages_menu_add_reaction(), onClick: handlers.onAddReaction })
  }
  if (handlers.onReply) {
    items.push({ label: community_messages_action_reply(), icon: Reply, onClick: handlers.onReply })
  }
  if (handlers.onCreateThread) {
    items.push({ label: community_messages_menu_create_thread(), onClick: handlers.onCreateThread })
  }
  if (handlers.onPin) {
    items.push(handlers.pinned
      ? { label: community_messages_menu_unpin_message(), onClick: handlers.onPin }
      : { label: community_messages_menu_pin_message(), onClick: handlers.onPin })
  }
  // Text-only like Pin. `marked` may still be resolving when the menu opens
  // (lazy single-row read) — it defaults to false, so the label reads "Mark"
  // and silently flips to "Unmark" once the read lands (no spinner, per Alli).
  if (handlers.onMark) {
    items.push(handlers.marked
      ? { label: community_messages_menu_unmark(), onClick: handlers.onMark }
      : { label: community_messages_menu_mark(), onClick: handlers.onMark })
  }
  if (handlers.onCopy) items.push({ label: community_messages_menu_copy_text(), onClick: handlers.onCopy })
  if (handlers.onShare) {
    items.push({
      label: handlers.shareLabel ?? community_messages_action_select_messages(),
      icon: Share,
      onClick: handlers.onShare,
    })
  }
  if (handlers.onDelete) {
    items.push({
      label: community_messages_menu_delete_message(),
      icon: Trash2,
      onClick: handlers.onDelete,
      destructive: true,
    })
  }
  return items
}

export function hasMessageMenu(handlers: Parameters<typeof messageMenuItems>[0]) {
  return messageMenuItems(handlers).length > 0
}

export type MessageMenuHandlers = Parameters<typeof messageMenuItems>[0]

export type MessageLinkMenuHandlers = {
  linkTarget?: MessageExternalLinkTarget | null
  onCopyLink?: (target: MessageExternalLinkTarget) => void
  onOpenLink?: (target: MessageExternalLinkTarget) => void
}

export function messageLinkMenuItems({
  linkTarget,
  onCopyLink,
  onOpenLink,
}: MessageLinkMenuHandlers): Item[] {
  if (!linkTarget || !onCopyLink || !onOpenLink) return []
  return [
    { label: community_messages_menu_copy_link(), onClick: () => onCopyLink(linkTarget) },
    { label: community_messages_menu_open_link(), icon: ExternalLink, onClick: () => onOpenLink(linkTarget) },
  ]
}

function IconSlot({ icon: Icon }: { icon?: Item["icon"] }) {
  return Icon ? <Icon className="size-4" /> : <span className="size-4" aria-hidden />
}

export function MessageContextItems(props: MessageMenuHandlers & MessageLinkMenuHandlers) {
  const allItems = messageMenuItems(props)
  const regularItems = allItems.filter((item) => !item.destructive)
  const destructiveItems = allItems.filter((item) => item.destructive)
  const linkItems = messageLinkMenuItems(props)
  return (
    <>
      {regularItems.map((it) => (
        <ContextMenuItem key={it.label} onClick={it.onClick}>
          <IconSlot icon={it.icon} /> {it.label}
        </ContextMenuItem>
      ))}
      {linkItems.length > 0 && regularItems.length > 0 && <ContextMenuSeparator />}
      {linkItems.map((it) => (
        <ContextMenuItem key={it.label} onClick={it.onClick}>
          <IconSlot icon={it.icon} /> {it.label}
        </ContextMenuItem>
      ))}
      {destructiveItems.length > 0 && (regularItems.length > 0 || linkItems.length > 0) && <ContextMenuSeparator />}
      {destructiveItems.map((it) => (
        <ContextMenuItem key={it.label} variant="destructive" onClick={it.onClick}>
          <IconSlot icon={it.icon} /> {it.label}
        </ContextMenuItem>
      ))}
    </>
  )
}

export function MessageDropdownItems({
  touch = false,
  ...props
}: MessageMenuHandlers & MessageLinkMenuHandlers & { touch?: boolean }) {
  const allItems = messageMenuItems(props)
  const regularItems = allItems.filter((item) => !item.destructive)
  const destructiveItems = allItems.filter((item) => item.destructive)
  const linkItems = messageLinkMenuItems(props)
  return (
    <>
      {regularItems.map((it) => (
        <DropdownMenuItem
          key={it.label}
          onClick={it.onClick}
          className={touch ? "min-h-11" : undefined}
        >
          <IconSlot icon={it.icon} /> {it.label}
        </DropdownMenuItem>
      ))}
      {linkItems.length > 0 && regularItems.length > 0 && <DropdownMenuSeparator />}
      {linkItems.map((it) => (
        <DropdownMenuItem
          key={it.label}
          onClick={it.onClick}
          className={touch ? "min-h-11" : undefined}
        >
          <IconSlot icon={it.icon} /> {it.label}
        </DropdownMenuItem>
      ))}
      {destructiveItems.length > 0 && (regularItems.length > 0 || linkItems.length > 0) && <DropdownMenuSeparator />}
      {destructiveItems.map((it) => (
        <DropdownMenuItem
          key={it.label}
          variant="destructive"
          onClick={it.onClick}
          className={touch ? "min-h-11" : undefined}
        >
          <IconSlot icon={it.icon} /> {it.label}
        </DropdownMenuItem>
      ))}
    </>
  )
}
