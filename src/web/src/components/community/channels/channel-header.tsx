"use client"

import * as m from "#paraglide/messages"
import { common_action_back } from "#paraglide/messages/common_action_back"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_label_name } from "#paraglide/messages/common_label_name"
import { community_bots_local_triggers_delete_action } from "#paraglide/messages/community_bots_local_triggers_delete_action"
import { community_bots_local_triggers_delete_title } from "#paraglide/messages/community_bots_local_triggers_delete_title"
import { community_channels_delete_group } from "#paraglide/messages/community_channels_delete_group"
import { community_channels_delete_group_desc } from "#paraglide/messages/community_channels_delete_group_desc"
import { community_channels_group_dm_name_aria } from "#paraglide/messages/community_channels_group_dm_name_aria"
import { community_channels_group_dm_name_placeholder } from "#paraglide/messages/community_channels_group_dm_name_placeholder"
import { community_channels_leave_channel_title } from "#paraglide/messages/community_channels_leave_channel_title"
import { community_channels_leave_group_desc } from "#paraglide/messages/community_channels_leave_group_desc"
import { community_channels_leave_target_title } from "#paraglide/messages/community_channels_leave_target_title"
import { community_channels_leave_thread_desc } from "#paraglide/messages/community_channels_leave_thread_desc"
import { community_channels_leave_thread_title } from "#paraglide/messages/community_channels_leave_thread_title"
import { community_channels_mute_channel } from "#paraglide/messages/community_channels_mute_channel"
import { community_channels_mute_group } from "#paraglide/messages/community_channels_mute_group"
import { community_channels_mute_thread } from "#paraglide/messages/community_channels_mute_thread"
import { community_channels_notif_currently } from "#paraglide/messages/community_channels_notif_currently"
import { community_channels_pinned_menu_item } from "#paraglide/messages/community_channels_pinned_menu_item"
import { community_channels_rename_chat_topic_aria } from "#paraglide/messages/community_channels_rename_chat_topic_aria"
import { community_channels_rename_thread_aria } from "#paraglide/messages/community_channels_rename_thread_aria"
import { community_channels_rename_thread_title } from "#paraglide/messages/community_channels_rename_thread_title"
import { community_channels_rename_topic_placeholder } from "#paraglide/messages/community_channels_rename_topic_placeholder"
import { community_channels_retry_title } from "#paraglide/messages/community_channels_retry_title"
import { community_channels_threads } from "#paraglide/messages/community_channels_threads"
import { community_channels_unmute_channel } from "#paraglide/messages/community_channels_unmute_channel"
import { community_channels_unmute_group } from "#paraglide/messages/community_channels_unmute_group"
import { community_channels_unmute_thread } from "#paraglide/messages/community_channels_unmute_thread"
import { community_machines_accounts_rename } from "#paraglide/messages/community_machines_accounts_rename"
import { community_members_leave } from "#paraglide/messages/community_members_leave"
import { tools_codex_save_prefix } from "#paraglide/messages/tools_codex_save_prefix"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useEffect, useRef, useState, type ReactNode } from "react"
import type { LucideIcon } from "lucide-react"
import { AtSign, Bell, BellOff, Lock, PencilOff, Pin, Users, MessagesSquare, ChevronLeft, Pencil, MoreHorizontal, RotateCcw, LogOut, Trash2 } from "@/components/icons/lucide";
import {
  MAX_GROUP_DM_NAME_LENGTH,
  MAX_THREAD_NAME_LENGTH,
  NOTIF_LEVELS,
  USE_SERVER_DEFAULT,
  type NotifLevel,
} from "@alook/shared"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { IconButton } from "@/components/ui/icon-button"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { avatarInitial } from "@/lib/community/media/avatar"
import { Input } from "@/components/ui/input"
import { onEnterSubmit } from "@/lib/ime"
import { CreateDialogShell } from "../settings/create-dialog-shell"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Skeleton } from "@/components/ui/skeleton"
import { EntityIcon } from "../entity-icon"
import { InlineMarkdown } from "../messages/markdown/inline-marks"
import { SlugHint } from "../settings/slug-hint"
import { previewSlug } from "@/lib/community/channels/slug-preview"
import { ServerIcon } from "@/components/community/server-icon"
import type { RightPanel } from "@/components/community/shell/panel-types"
import type { EntityKind } from "@/lib/community/models/navigation"
import { tid } from "@/lib/community/testids"
import { DELETE_BOT_CHAT_DIALOG_COPY } from "@/lib/community/channels/dm-cache"
import { getNotifLevelCopy } from "@/lib/community/channels/notif-level-copy"
import {
  MessageHeader,
  MessageHeaderMobileBack,
  MessageHeaderTitlePlaceholder,
  type MessageHeaderMobileBackDisplay,
  type MessageHeaderTitleState,
} from "./message-header"
import { useConversationActivity } from "@/contexts/view-activity"

export function ChannelHeaderSkeleton({ kind = "text" }: { kind?: EntityKind } = {}) {
  const actionCount = kind === "forum" ? 2 : 3
  return (
    <MessageHeader
      leading={(
        <div
          data-testid={tid.messageHeaderLeadingLoading}
          data-slot="loading-mobile-leading"
          data-channel-header-full={kind === "thread" || undefined}
          aria-hidden
          className={
            `-ml-3 grid size-11 shrink-0 place-items-center ${
              kind === "thread" ? "sm:ml-0 sm:size-7" : "sm:hidden"
            }`
          }
        >
          <Skeleton className="size-6 rounded-md" />
        </div>
      )}
      identityClassName="gap-2"
      identity={(
        <>
          <Skeleton className={`size-6 rounded-md ${kind === "thread" ? "" : "sm:ml-1"}`} />
          <MessageHeaderTitlePlaceholder state="pending" />
        </>
      )}
      actions={(
        <span data-channel-header-full className="contents">
          {Array.from({ length: actionCount }).map((_, index) => (
            <span key={index} className="grid size-7 shrink-0 place-items-center">
              <Skeleton className="size-5 rounded-md" />
            </span>
          ))}
        </span>
      )}
    />
  )
}

// A channel can inherit the server default (UI-only sentinel) or pin one of the
// three real levels. Derived from the shared single-source so the strings can't
// drift from the notif-level bijection.
export type ChannelNotifLevel = typeof USE_SERVER_DEFAULT | NotifLevel

export type ChannelHeaderConversationKind = "channel" | "group" | "thread"

export function ChannelHeader({
  channel, rightPanel, onToggle, notifLevel, onSetNotifLevel, inheritedNotifLevel, defaultNotifLabel, defaultNotifHint,
  kind = "text", conversationKind, server, mobileBack, mobileBackDisplay = "viewport", onBack, tools,
  onRename, onLeave, showLeave, onDissolve, onDelete, deleteLabel, deleteTitle, deleteDescription, deleteTestId,
  leaveDescription, leaveDisabledReason,
  leadingIcon, badge, secondaryTopic, allowFreeformRename, renameValue, renameTitle, noServerDefaultNotif,
  titleState = "ready", onRetryTitle, retryingTitle, isPrivate = false, isReadOnly = false,
}: {
  channel: string
  titleState?: MessageHeaderTitleState
  onRetryTitle?: () => void
  retryingTitle?: boolean
  isPrivate?: boolean
  isReadOnly?: boolean
  kind?: EntityKind
  conversationKind?: ChannelHeaderConversationKind
  rightPanel: RightPanel
  onToggle: (k: Exclude<RightPanel, null>) => void
  notifLevel?: ChannelNotifLevel
  onSetNotifLevel?: (l: ChannelNotifLevel) => void
  inheritedNotifLevel?: NotifLevel
  defaultNotifLabel?: string
  defaultNotifHint?: string
  onRename?: (name: string) => void | Promise<void>
  onLeave?: () => void | Promise<void>
  showLeave?: boolean
  onDissolve?: () => void | Promise<void>
  onDelete?: () => void | Promise<void>
  deleteLabel?: string
  deleteTitle?: string
  deleteDescription?: string
  deleteTestId?: string
  leaveDescription?: string
  leaveDisabledReason?: string
  leadingIcon?: ReactNode
  badge?: ReactNode
  secondaryTopic?: { value: string; placeholder?: string }
  allowFreeformRename?: boolean
  renameValue?: string
  renameTitle?: string
  noServerDefaultNotif?: boolean
  server?: { id: string; name: string; icon: string | null }
  mobileBack?: () => void
  mobileBackDisplay?: MessageHeaderMobileBackDisplay
  onBack?: () => void
  tools?: { threads?: boolean; pinned?: boolean; members?: boolean }
}) {

  const tool = (k: Exclude<RightPanel, null>, Icon: LucideIcon, label: string) => (
    <IconButton
      variant="ghost"
      size="icon-sm"
      onClick={() => onToggle(k)}
      tooltip={label}
      className={`text-muted-foreground hover:text-foreground ${rightPanel === k ? "bg-accent text-foreground" : ""}`}
    >
      <Icon className="size-4" />
    </IconButton>
  )
  const [renameOpen, setRenameOpen] = useState(false)
  const hoverCapable = useHoverCapable()
  const canRename = Boolean(onRename && titleState === "ready")
  const showMobileRenameInMenu = Boolean(canRename && mobileBack)
  const statusTooltip = isPrivate && isReadOnly
    ? m.community_channels_header_private_readonly()
    : isPrivate
      ? m.community_bots_memberships_private_channel_aria()
      : isReadOnly
        ? m.community_settings_channel_read_only_aria()
        : undefined
  const leading = (
    <span data-channel-header-full className="contents">
      {onBack && (
        <IconButton
          variant="ghost"
          size="icon-sm"
          onClick={onBack}
          className="text-muted-foreground hover:text-foreground"
          tooltip={common_action_back()}
        >
          <ChevronLeft className="size-5" />
        </IconButton>
      )}
      {mobileBack && <MessageHeaderMobileBack onNavigate={mobileBack} display={mobileBackDisplay} />}
    </span>
  )
  const defaultIconBox = (
    <div
      data-channel-header-icon
      role={statusTooltip ? "img" : undefined}
      aria-label={statusTooltip}
      className={`relative grid size-6 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground ${mobileBack ? (mobileBackDisplay === "viewport" ? "sm:ml-1" : "") : server ? "" : "ml-1"}`}
    >
      <EntityIcon kind={kind} className="size-4" />
      {(isPrivate || isReadOnly) && (
        <span
          data-slot={isPrivate ? "channel-header-private" : "channel-header-read-only"}
          data-testid={isReadOnly ? tid.channelReadOnlyBadge : undefined}
          data-channel-private={isPrivate ? "true" : undefined}
          data-channel-read-only={isReadOnly ? "true" : undefined}
          aria-hidden="true"
          className="pointer-events-none absolute -right-1 -bottom-1 flex size-3.5 items-center justify-center rounded-full bg-background text-muted-foreground ring-1 ring-border/80"
        >
          {isPrivate
            ? <Lock className="size-2.5 shrink-0" aria-hidden="true" />
            : <PencilOff className="size-2.5 shrink-0" aria-hidden="true" />}
        </span>
      )}
    </div>
  )
  const resolvedLeadingIcon = leadingIcon ?? (
    hoverCapable && statusTooltip ? (
      <Tooltip>
        <TooltipTrigger render={defaultIconBox} />
        <TooltipContent>{statusTooltip}</TooltipContent>
      </Tooltip>
    ) : defaultIconBox
  )
  const topicLabel = secondaryTopic ? (secondaryTopic.value || secondaryTopic.placeholder) : ""
  const topicInteractive = Boolean(secondaryTopic && canRename && onRename)
  const TopicTag = topicInteractive ? "button" : "span"
  const identity = (
    <>
      {server && <ServerCrumb id={server.id} name={server.name} icon={server.icon} className="ml-1" />}
      {resolvedLeadingIcon}
      {titleState !== "ready" ? <MessageHeaderTitlePlaceholder state={titleState} /> : secondaryTopic ? (
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span data-slot="channel-header-title" className="shrink-0 py-0.5 -my-0.5 text-base font-semibold" title={channel}>
            {channel}
          </span>
          <span aria-hidden="true" className="shrink-0 text-sm text-muted-foreground">·</span>
          <TopicTag
            {...(topicInteractive ? {
              type: "button" as const,
              "aria-label": topicLabel
                ? m.community_channels_header_edit_topic_named({ topic: topicLabel })
                : m.community_channels_header_edit_topic(),
              onClick: () => setRenameOpen(true),
            } : {})}
            data-slot="channel-header-topic"
            title={topicLabel}
            className={`flex min-w-0 max-w-full items-center text-sm font-normal text-muted-foreground${topicInteractive
              ? " relative rounded px-1 py-0.5 -my-0.5 transition-colors hover:bg-accent hover:text-foreground"
                + " focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                + " max-sm:after:absolute max-sm:after:-inset-y-2.5 max-sm:after:inset-x-0"
              : ""}`}
          ><span className="min-w-0 truncate">{topicLabel}</span></TopicTag>
        </span>
      ) : (
        <span
          data-testid={leadingIcon ? tid.groupDmHeaderTitle : undefined}
          className="min-w-0 truncate py-0.5 -my-0.5 text-base font-semibold"
          title={channel}
        >
          {kind === "thread" ? <InlineMarkdown text={channel} /> : channel}
        </span>
      )}
      {badge}
      {titleState === "unavailable" && onRetryTitle && (
        <IconButton
          variant="ghost"
          size="icon-sm"
          className="size-11 sm:size-7"
          tooltip={community_channels_retry_title()}
          disabled={retryingTitle}
          onClick={onRetryTitle}
        >
          <RotateCcw className="size-4" />
        </IconButton>
      )}
      {canRename && onRename && (
        <span data-channel-header-full className="contents">
          <IconButton
            variant="ghost"
            size="icon-sm"
            data-testid={allowFreeformRename && !secondaryTopic ? tid.groupDmHeaderRename : undefined}
            onClick={() => setRenameOpen(true)}
            className={`text-muted-foreground hover:text-foreground ${mobileBack ? "hidden sm:inline-flex" : ""}`}
            tooltip={community_machines_accounts_rename()}
          >
            <Pencil className="size-3.5" />
          </IconButton>
          <HeaderRenameDialog
            open={renameOpen}
            onOpenChange={setRenameOpen}
            label={renameValue ?? channel}
            onRename={onRename}
            freeform={allowFreeformRename}
            isTopic={Boolean(secondaryTopic)}
            dialogTitle={renameTitle}
          />
        </span>
      )}
    </>
  )
  const resolvedConversationKind: ChannelHeaderConversationKind =
    conversationKind ?? (kind === "thread" ? "thread" : "channel")
  const actions = (
    <span data-channel-header-full className="contents">
      {tools?.members !== false && tool("members", Users, m.community_shell_member_list_tooltip())}
      <ChannelNotifDropdown
        conversationKind={resolvedConversationKind}
        level={notifLevel ?? (noServerDefaultNotif ? "All Messages" : USE_SERVER_DEFAULT)}
        onSetLevel={onSetNotifLevel}
        includeServerDefault={!noServerDefaultNotif}
        inheritedLevel={inheritedNotifLevel}
        defaultLabel={defaultNotifLabel}
        defaultHint={defaultNotifHint}
      />
      <ChannelOverflowMenu
        channel={channel}
        kind={kind}
        conversationKind={resolvedConversationKind}
        rightPanel={rightPanel}
        onToggle={onToggle}
        showThreads={tools?.threads !== false}
        showPinned={tools?.pinned !== false}
        onMobileRename={showMobileRenameInMenu ? () => setRenameOpen(true) : undefined}
        mobileRenameLabel={renameTitle ?? community_machines_accounts_rename()}
        onLeave={onLeave}
        showLeave={showLeave}
        onDissolve={onDissolve}
        onDelete={onDelete}
        deleteLabel={deleteLabel}
        deleteTitle={deleteTitle}
        deleteDescription={deleteDescription}
        deleteTestId={deleteTestId}
        leaveDescription={leaveDescription}
        leaveDisabledReason={leaveDisabledReason}
      />
    </span>
  )
  return (
    <MessageHeader
      leading={leading}
      identityClassName="gap-2"
      identity={identity}
      actions={actions}
    />
  )
}

function ChannelOverflowMenu({
  channel, kind, conversationKind, rightPanel, onToggle, showThreads, showPinned, onMobileRename, mobileRenameLabel,
  onLeave, showLeave, onDissolve, onDelete, deleteLabel, deleteTitle, deleteDescription, deleteTestId,
  leaveDescription, leaveDisabledReason,
}: {
  channel: string
  kind: EntityKind
  conversationKind: ChannelHeaderConversationKind
  rightPanel: RightPanel
  onToggle: (k: Exclude<RightPanel, null>) => void
  showThreads: boolean
  showPinned: boolean
  onMobileRename?: () => void
  mobileRenameLabel?: string
  onLeave?: () => void | Promise<void>
  showLeave?: boolean
  onDissolve?: () => void | Promise<void>
  onDelete?: () => void | Promise<void>
  deleteLabel?: string
  deleteTitle?: string
  deleteDescription?: string
  deleteTestId?: string
  leaveDescription?: string
  leaveDisabledReason?: string
}) {
  const [confirmTarget, setConfirmTarget] = useAtom(useCreateAtom<{ channel: string; mode: "leave" | "dissolve" | "delete" } | null>(null))
  const [leaving, setLeaving] = useState(false)
  const leavingRef = useRef(false)
  const active = useConversationActivity()
  const hoverCapable = useHoverCapable()
  const confirmOpen = active && confirmTarget?.channel === channel
  const confirmMode = confirmTarget?.mode ?? "leave"
  const hasLeaveAction = Boolean(onLeave) || Boolean(showLeave)
  const hasDissolveAction = Boolean(onDissolve)
  const hasDeleteAction = Boolean(onDelete)
  const hasDesktopItems = showThreads || showPinned || hasLeaveAction || hasDissolveAction
    || hasDeleteAction || Boolean(leaveDisabledReason)
  const showMenu = hasDesktopItems || Boolean(onMobileRename)
  const activeInside = (rightPanel === "threads" && showThreads) || (rightPanel === "pinned" && showPinned)
  useEffect(() => { setConfirmTarget(null) }, [active, channel, setConfirmTarget])

  const confirmAction = async () => {
    const fn = confirmMode === "dissolve" ? onDissolve : confirmMode === "delete" ? onDelete : onLeave
    if (!active || !fn || leavingRef.current) return
    leavingRef.current = true
    setLeaving(true)
    try {
      await fn()
      setConfirmTarget(null)
    } catch {
      // Caller surfaces toastApiError; keep dialog open so user can retry or cancel.
    } finally {
      leavingRef.current = false
      setLeaving(false)
    }
  }

  const moreOptionsLabel = conversationKind === "channel"
    ? m.community_channels_header_more_channel_options()
    : m.community_channels_header_more_options()
  const triggerButton = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={moreOptionsLabel}
      className={`text-muted-foreground hover:text-foreground ${activeInside ? "bg-accent text-foreground" : ""} ${!hasDesktopItems && onMobileRename ? "sm:hidden" : ""}`}
    />
  )

  return (
    <>
      {showMenu && <DropdownMenu>
        {hoverCapable ? (
          <Tooltip>
            <DropdownMenuTrigger render={<TooltipTrigger render={triggerButton} />}>
              <MoreHorizontal className="size-4" />
            </DropdownMenuTrigger>
            <TooltipContent>{moreOptionsLabel}</TooltipContent>
          </Tooltip>
        ) : (
          <DropdownMenuTrigger render={triggerButton}>
            <MoreHorizontal className="size-4" />
          </DropdownMenuTrigger>
        )}
        <DropdownMenuContent align="end" className="w-56">
          {showThreads && (
            <DropdownMenuCheckboxItem
              closeOnClick
              checked={rightPanel === "threads"}
              onCheckedChange={() => onToggle("threads")}
            >
              <MessagesSquare className="size-4" />
              <span className="flex-1">{community_channels_threads()}</span>
            </DropdownMenuCheckboxItem>
          )}
          {showPinned && (
            <DropdownMenuCheckboxItem
              closeOnClick
              checked={rightPanel === "pinned"}
              onCheckedChange={() => onToggle("pinned")}
            >
              <Pin className="size-4" />
              <span className="flex-1">{community_channels_pinned_menu_item()}</span>
            </DropdownMenuCheckboxItem>
          )}
          {onMobileRename && (
            <DropdownMenuItem className="sm:hidden" onClick={onMobileRename}>
              <Pencil className="size-4" />
              <span className="flex-1">{mobileRenameLabel ?? community_machines_accounts_rename()}</span>
            </DropdownMenuItem>
          )}
          {(hasLeaveAction || hasDissolveAction || hasDeleteAction || leaveDisabledReason)
            && (showThreads || showPinned || onMobileRename) && (
            <DropdownMenuSeparator className={!(showThreads || showPinned) ? "sm:hidden" : undefined} />
          )}
          {hasLeaveAction && !leaveDisabledReason && (
            <DropdownMenuItem
              variant="destructive"
              data-testid={tid.groupDmLeave}
              onClick={() => setConfirmTarget({ channel, mode: "leave" })}
            >
              <LogOut className="size-4" />
              <span className="flex-1">{community_members_leave()}</span>
            </DropdownMenuItem>
          )}
          {leaveDisabledReason && (
            <div className="px-2 py-1.5 text-xs text-muted-foreground">{leaveDisabledReason}</div>
          )}
          {hasDissolveAction && (
            <DropdownMenuItem
              variant="destructive"
              data-testid={tid.groupDmDissolve}
              onClick={() => setConfirmTarget({ channel, mode: "dissolve" })}
            >
              <Trash2 className="size-4" />
              <span className="flex-1">{community_channels_delete_group()}</span>
            </DropdownMenuItem>
          )}
          {hasDeleteAction && (
            <DropdownMenuItem
              variant="destructive"
              data-testid={deleteTestId}
              onClick={() => setConfirmTarget({ channel, mode: "delete" })}
            >
              <Trash2 className="size-4" />
              <span className="flex-1">
                {deleteLabel ?? community_bots_local_triggers_delete_action()}
              </span>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>}
      {confirmOpen && (() => {
        const copy = confirmMode === "dissolve"
          ? {
              title: community_bots_local_triggers_delete_title({ name: channel }),
              description: community_channels_delete_group_desc(),
              confirmLabel: community_channels_delete_group(),
              loadingLabel: m.community_bots_local_triggers_delete_loading(),
              disabled: !onDissolve,
            }
          : confirmMode === "delete"
            ? {
                title: deleteTitle ?? community_bots_local_triggers_delete_title({ name: channel }),
                description: deleteDescription ?? DELETE_BOT_CHAT_DIALOG_COPY.description,
                confirmLabel: deleteLabel ?? community_bots_local_triggers_delete_action(),
                loadingLabel: m.community_bots_local_triggers_delete_loading(),
                disabled: !onDelete,
              }
            : {
                title:
                  conversationKind === "channel"
                    ? community_channels_leave_channel_title({ name: channel })
                    : conversationKind === "thread"
                      ? community_channels_leave_thread_title({ name: channel })
                      : community_channels_leave_target_title({ name: channel }),
                description: leaveDescription ?? (kind === "thread"
                  ? community_channels_leave_thread_desc()
                  : community_channels_leave_group_desc()),
                confirmLabel: community_members_leave(),
                loadingLabel: m.community_bots_memberships_leaving(),
                disabled: !onLeave,
              }
        return (
          <ConfirmDialog
            open
            onOpenChange={(open) => { if (!open && !leaving) setConfirmTarget(null) }}
            title={copy.title}
            description={copy.description}
            confirmLabel={copy.confirmLabel}
            loadingLabel={copy.loadingLabel}
            loading={leaving}
            confirmDisabled={copy.disabled}
            confirmVariant="destructive"
            onConfirm={() => { void confirmAction() }}
          />
        )
      })()}
    </>
  )
}

function ServerCrumb({ id, name, icon, className = "" }: { id: string; name: string; icon: string | null; className?: string }) {
  return (
    <ServerIcon
      id={id}
      name={name}
      initial={avatarInitial(name)}
      icon={icon}
      size={24}
      fontSize={14}
      className={`relative grid size-6 shrink-0 place-items-center overflow-hidden rounded-md ${icon ? "font-semibold text-[0.6875rem] bg-secondary text-foreground" : "font-brand font-bold text-sm text-white [text-shadow:0_1px_2px_rgb(0_0_0/0.35)]"} ${className}`}
      title={name}
    />
  )
}

const MUTED_LEVEL: NotifLevel = NOTIF_LEVELS.find((l) => l.value === "nothing")!.display
const MENTIONS_LEVEL: NotifLevel = NOTIF_LEVELS.find((l) => l.value === "mentions")!.display

export function NotifBellGlyph({ state }: { state: "all" | "mentions" | "muted" }) {
  if (state === "muted") return <BellOff className="size-4" aria-hidden="true" />
  if (state === "mentions") {
    return (
      <span className="relative inline-flex items-center justify-center">
        <Bell className="size-4" aria-hidden="true" />
        <span
          aria-hidden="true"
          data-notif-indicator="mentions"
          className="pointer-events-none absolute -right-1.5 -bottom-1 flex size-3.5 items-center justify-center rounded-full bg-background text-primary ring-1 ring-border/80"
        >
          <AtSign className="size-2.5" />
        </span>
      </span>
    )
  }
  return <Bell className="size-4" aria-hidden="true" />
}

function ChannelNotifDropdown({
  conversationKind,
  level,
  onSetLevel,
  includeServerDefault = true,
  inheritedLevel,
  defaultLabel = m.community_channels_notif_use_default(),
  defaultHint,
}: {
  conversationKind: ChannelHeaderConversationKind
  level: ChannelNotifLevel
  onSetLevel?: (l: ChannelNotifLevel) => void
  includeServerDefault?: boolean
  inheritedLevel?: NotifLevel
  defaultLabel?: string
  defaultHint?: string
}) {
  const hoverCapable = useHoverCapable()
  const effectiveLevel: NotifLevel = level === USE_SERVER_DEFAULT
    ? (inheritedLevel ?? "All Messages")
    : level
  const isMuted = effectiveLevel === MUTED_LEVEL
  const isMentionsOnly = effectiveLevel === MENTIONS_LEVEL
  const notifState = isMuted ? "muted" : isMentionsOnly ? "mentions" : "all"
  const inheritedOption = inheritedLevel ? NOTIF_LEVELS.find((l) => l.display === inheritedLevel) : undefined
  const inheritedCopy = inheritedOption ? getNotifLevelCopy(inheritedOption.value) : undefined
  const options: { value: ChannelNotifLevel; label: string; hint?: string }[] = [
    ...(includeServerDefault
      ? [{
          value: USE_SERVER_DEFAULT,
          label: defaultLabel,
          hint: defaultHint ?? (
            inheritedCopy
              ? community_channels_notif_currently({ label: inheritedCopy.label })
              : undefined
          ),
        }]
      : []),
    ...NOTIF_LEVELS.map((l) => ({ value: l.display, ...getNotifLevelCopy(l.value) })),
  ]
  const unmuteTarget: ChannelNotifLevel = includeServerDefault && inheritedLevel !== MUTED_LEVEL
    ? USE_SERVER_DEFAULT
    : "All Messages"
  const muteToggleLabel =
    conversationKind === "group"
      ? (isMuted ? community_channels_unmute_group() : community_channels_mute_group())
      : conversationKind === "thread"
        ? (isMuted ? community_channels_unmute_thread() : community_channels_mute_thread())
        : (isMuted ? community_channels_unmute_channel() : community_channels_mute_channel())
  const notifLabel =
    conversationKind === "group"
      ? m.community_channels_notif_group()
      : conversationKind === "thread"
        ? m.community_channels_notif_thread()
        : m.community_channels_notif_channel()
  const tooltipLabel = isMuted
    ? m.community_channels_notif_tooltip_muted({ notifLabel })
    : isMentionsOnly
      ? m.community_channels_notif_tooltip_mentions({ notifLabel })
      : m.community_channels_notif_tooltip_all({ notifLabel })
  const triggerButton = (
    <Button
      variant="ghost"
      size="icon-sm"
      data-notif-state={notifState}
      className={isMuted ? "text-destructive hover:text-destructive" : isMentionsOnly ? "text-foreground" : "text-muted-foreground hover:text-foreground"}
      aria-label={notifLabel}
    />
  )
  const triggerIcon = <NotifBellGlyph state={notifState} />
  return (
    <DropdownMenu>
      {hoverCapable ? (
        <Tooltip>
          <DropdownMenuTrigger render={<TooltipTrigger render={triggerButton} />}>
            {triggerIcon}
          </DropdownMenuTrigger>
          <TooltipContent>{tooltipLabel}</TooltipContent>
        </Tooltip>
      ) : (
        <DropdownMenuTrigger render={triggerButton}>
          {triggerIcon}
        </DropdownMenuTrigger>
      )}
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuItem onClick={() => onSetLevel?.(isMuted ? unmuteTarget : MUTED_LEVEL)}>
          {isMuted ? <Bell className="size-4" /> : <BellOff className="size-4" />}
          <span>{muteToggleLabel}</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup
          value={level}
          onValueChange={(next) => onSetLevel?.(next as ChannelNotifLevel)}
        >
          {options.map((n) => (
            <DropdownMenuRadioItem key={n.value} value={n.value} closeOnClick>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="text-sm">{n.label}</span>
                {n.hint && <span className="text-xs text-muted-foreground">{n.hint}</span>}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function HeaderRenameDialog({
  open,
  onOpenChange,
  label,
  onRename,
  freeform = false,
  isTopic = false,
  dialogTitle,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  label: string
  onRename: (name: string) => void | Promise<void>
  freeform?: boolean
  isTopic?: boolean
  dialogTitle?: string
}) {
  const [draft, setDraft] = useAtom(useCreateAtom(label))
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  // Keep the draft mirror in sync with the upstream label whenever the dialog
  // is closed — covers WS-driven renames and channel switches (the parent
  // component is reused across channelId changes).
  useEffect(() => {
    if (!open) setDraft(label)
  }, [label, open, setDraft])
  const draftPreview = previewSlug(draft)
  const trimmedDraft = draft.trim()
  const maxFreeformLength = isTopic ? MAX_THREAD_NAME_LENGTH : MAX_GROUP_DM_NAME_LENGTH
  const validDraft = freeform
    ? (!isTopic || trimmedDraft.length > 0) && trimmedDraft.length <= maxFreeformLength
    : Boolean(draftPreview.slug)
  const dirty = trimmedDraft !== label
  const save = async () => {
    if (savingRef.current) return
    if (!validDraft || !dirty) return
    savingRef.current = true
    setSaving(true)
    try {
      await onRename(trimmedDraft)
      onOpenChange(false)
    } catch {
      // The owner surfaces the API error. Keep the dialog and draft open so
      // the user can correct or retry the same title.
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }
  if (!open) return null
  return (
    <CreateDialogShell
      open
      onClose={() => { if (!saving) onOpenChange(false) }}
      title={dialogTitle ?? community_channels_rename_thread_title()}
      mutedTitle={false}
      footer={(
        <>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={saving}>
            {common_action_cancel()}
          </Button>
          <Button
            size="sm"
            data-testid={freeform ? tid.groupDmRenameSubmit : undefined}
            onClick={() => void save()}
            disabled={!validDraft || !dirty || saving}
          >
            {tools_codex_save_prefix().trim()}
          </Button>
        </>
      )}
    >
      <div className="px-5 pb-4 pt-2">
        <label className="block">
          <div className="mb-2 text-xs font-semibold text-muted-foreground">
            {common_label_name()}
          </div>
          <Input
            data-testid={freeform ? tid.groupDmRenameInput : undefined}
            value={draft}
            maxLength={freeform ? maxFreeformLength : undefined}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(event) => onEnterSubmit(() => { void save() })(event)}
            placeholder={
              isTopic
                ? community_channels_rename_topic_placeholder()
                : freeform
                  ? community_channels_group_dm_name_placeholder()
                  : "thread-name"
            }
            aria-label={
              isTopic
                ? community_channels_rename_chat_topic_aria()
                : freeform
                  ? community_channels_group_dm_name_aria()
                  : community_channels_rename_thread_aria()
            }
            className="h-10"
            autoFocus
          />
          {!freeform && <SlugHint {...draftPreview} />}
        </label>
      </div>
    </CreateDialogShell>
  )
}
