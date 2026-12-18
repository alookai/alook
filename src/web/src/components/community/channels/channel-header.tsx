"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store"
import { useEffect, useRef, useState, type ReactNode } from "react"
import type { LucideIcon } from "lucide-react"
import { AtSign, Bell, BellOff, Lock, PencilOff, Pin, Users, MessagesSquare, ChevronLeft, Pencil, MoreHorizontal, RotateCcw, LogOut, Trash2 } from "@/components/icons/lucide";
import { NOTIF_LEVELS, USE_SERVER_DEFAULT, type NotifLevel } from "@alook/shared"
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
import { MessageHeader, MessageHeaderMobileBack, MessageHeaderTitlePlaceholder, type MessageHeaderTitleState } from "./message-header"
import { ThreadPanelActionsFrame } from "./thread-panel-actions"
import { useConversationActivity } from "@/contexts/view-activity"

export function ChannelHeaderSkeleton({
  kind = "text",
  compactActions = false,
  layoutPending = false,
}: {
  kind?: EntityKind
  compactActions?: boolean
  layoutPending?: boolean
} = {}) {
  const actionCount = compactActions || kind === "forum" ? 2 : 3
  return (
    <MessageHeader
      leading={(
        <div
          data-testid={tid.messageHeaderLeadingLoading}
          data-slot="loading-mobile-leading"
          data-channel-header-full={kind === "thread" || undefined}
          aria-hidden
          className={`-ml-3 grid size-11 shrink-0 place-items-center ${kind === "thread" && !compactActions ? "" : "sm:hidden"}`}
        >
          <Skeleton className="size-6 rounded-md" />
        </div>
      )}
      identityClassName="gap-2"
      identity={(
        <>
          <Skeleton data-channel-header-icon className={`size-6 rounded-md ${kind === "thread" ? compactActions ? "ml-1" : "" : "sm:ml-1"}`} />
          <MessageHeaderTitlePlaceholder state="pending" />
        </>
      )}
      actions={(
        <>
          {(!compactActions || kind !== "thread") && <span data-channel-header-full className="contents">
            {Array.from({ length: actionCount }).map((_, index) => (
              <span key={index} className="grid size-7 shrink-0 place-items-center">
                <Skeleton className="size-5 rounded-md" />
              </span>
            ))}
          </span>}
          {kind === "thread" && (compactActions || layoutPending) && <ThreadPanelActionsFrame>
            <span className="grid size-7 shrink-0 place-items-center"><Skeleton className="size-5 rounded-md" /></span>
            <span className="grid size-7 shrink-0 place-items-center"><Skeleton className="size-5 rounded-md" /></span>
          </ThreadPanelActionsFrame>}
        </>
      )}
    />
  )
}

// A channel can inherit the server default (UI-only sentinel) or pin one of the
// three real levels. Derived from the shared single-source so the strings can't
// drift from the notif-level bijection.
export type ChannelNotifLevel = typeof USE_SERVER_DEFAULT | NotifLevel

export function ChannelHeader({
  channel, rightPanel, onToggle, notifLevel, onSetNotifLevel, inheritedNotifLevel, defaultNotifLabel, defaultNotifHint,
  kind = "text", server, mobileBack, mobileBackDisplay = "viewport", onBack, tools,
  onRename, onLeave, showLeave, onDissolve, leaveDescription, leaveDisabledReason,
  leadingIcon, badge, allowFreeformRename, renameValue, renameTitle, noServerDefaultNotif,
  endActions, compactActions, titleState = "ready", onRetryTitle, retryingTitle, isPrivate = false, isReadOnly = false,
}: {
  channel: string
  titleState?: MessageHeaderTitleState
  onRetryTitle?: () => void
  retryingTitle?: boolean
  isPrivate?: boolean
  isReadOnly?: boolean
  kind?: EntityKind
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
  leaveDescription?: string
  leaveDisabledReason?: string
  leadingIcon?: ReactNode
  badge?: ReactNode
  allowFreeformRename?: boolean
  renameValue?: string
  renameTitle?: string
  noServerDefaultNotif?: boolean
  server?: { id: string; name: string; icon: string | null }
  mobileBack?: () => void
  mobileBackDisplay?: "viewport" | "always"
  onBack?: () => void
  tools?: { threads?: boolean; pinned?: boolean; members?: boolean }
  endActions?: ReactNode
  compactActions?: boolean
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
    ? "Private · Read-only channel"
    : isPrivate
      ? "Private channel"
      : isReadOnly
        ? "Read-only channel"
        : undefined
  const leading = (
    <span data-channel-header-full className="contents">
      {onBack && (
        <IconButton variant="ghost" size="icon-sm" onClick={onBack} className="text-muted-foreground hover:text-foreground" tooltip="Back"><ChevronLeft className="size-5" /></IconButton>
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
  const identity = (
    <>
      {server && <ServerCrumb id={server.id} name={server.name} icon={server.icon} className="ml-1" />}
      {resolvedLeadingIcon}
      {titleState === "ready" ? <span data-testid={leadingIcon ? tid.groupDmHeaderTitle : undefined} className="min-w-0 truncate py-0.5 -my-0.5 text-base font-semibold" title={channel}>{kind === "thread" ? <InlineMarkdown text={channel} /> : channel}</span>
        : <MessageHeaderTitlePlaceholder state={titleState} />}
      {badge}
      {titleState === "unavailable" && onRetryTitle && <IconButton variant="ghost" size="icon-sm"
        className="size-11 sm:size-7" tooltip="Retry title" disabled={retryingTitle} onClick={onRetryTitle}>
        <RotateCcw className="size-4" />
      </IconButton>}
      {canRename && onRename && (
        <span data-channel-header-full className="contents">
          <IconButton
            variant="ghost"
            size="icon-sm"
            data-testid={allowFreeformRename ? tid.groupDmHeaderRename : undefined}
            onClick={() => setRenameOpen(true)}
            className={`text-muted-foreground hover:text-foreground ${mobileBack ? "hidden sm:inline-flex" : ""}`}
            tooltip="Rename"
          >
            <Pencil className="size-3.5" />
          </IconButton>
          <HeaderRenameDialog
            open={renameOpen}
            onOpenChange={setRenameOpen}
            label={renameValue ?? channel}
            onRename={onRename}
            freeform={allowFreeformRename}
            dialogTitle={renameTitle}
          />
        </span>
      )}
    </>
  )
  const actions = (
    <>
      {!compactActions && (
        <span data-channel-header-full className="contents">
          {tools?.members !== false && tool("members", Users, "Member list")}
          <ChannelNotifDropdown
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
            rightPanel={rightPanel}
            onToggle={onToggle}
            showThreads={tools?.threads !== false}
            showPinned={tools?.pinned !== false}
            onMobileRename={showMobileRenameInMenu ? () => setRenameOpen(true) : undefined}
            mobileRenameLabel={renameTitle ?? "Rename"}
            onLeave={onLeave}
            showLeave={showLeave}
            onDissolve={onDissolve}
            leaveDescription={leaveDescription}
            leaveDisabledReason={leaveDisabledReason}
          />
        </span>
      )}
      {endActions}
    </>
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
  channel, kind, rightPanel, onToggle, showThreads, showPinned, onMobileRename, mobileRenameLabel, onLeave, showLeave, onDissolve, leaveDescription, leaveDisabledReason,
}: {
  channel: string
  kind: EntityKind
  rightPanel: RightPanel
  onToggle: (k: Exclude<RightPanel, null>) => void
  showThreads: boolean
  showPinned: boolean
  onMobileRename?: () => void
  mobileRenameLabel?: string
  onLeave?: () => void | Promise<void>
  showLeave?: boolean
  onDissolve?: () => void | Promise<void>
  leaveDescription?: string
  leaveDisabledReason?: string
}) {
  const [confirmTarget, setConfirmTarget] = useAtom(useCreateAtom<{ channel: string; mode: "leave" | "dissolve" } | null>(null))
  const [leaving, setLeaving] = useState(false)
  const [menuState, setMenuState] = useState<{ activated: boolean; defaultOpen: boolean }>({ activated: false, defaultOpen: false })
  const leavingRef = useRef(false)
  const active = useConversationActivity()
  const hoverCapable = useHoverCapable()
  const confirmOpen = active && confirmTarget?.channel === channel
  const confirmMode = confirmTarget?.mode ?? "leave"
  const hasLeaveAction = Boolean(onLeave) || Boolean(showLeave)
  const hasDissolveAction = Boolean(onDissolve)
  const hasDesktopItems = showThreads || showPinned || hasLeaveAction || hasDissolveAction || Boolean(leaveDisabledReason)
  const showMenu = hasDesktopItems || Boolean(onMobileRename)
  const activeInside = (rightPanel === "threads" && showThreads) || (rightPanel === "pinned" && showPinned)
  useEffect(() => { setConfirmTarget(null) }, [active, channel, setConfirmTarget])

  const confirmAction = async () => {
    const fn = confirmMode === "dissolve" ? onDissolve : onLeave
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

  const triggerButton = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="More channel options"
      className={`text-muted-foreground hover:text-foreground ${activeInside ? "bg-accent text-foreground" : ""} ${!hasDesktopItems && onMobileRename ? "sm:hidden" : ""}`}
    />
  )

  return (
    <>
      {showMenu && (!menuState.activated ? (
        <IconButton
          variant="ghost"
          size="icon-sm"
          tooltip="More channel options"
          aria-haspopup="menu"
          aria-expanded={false}
          onPointerEnter={() => setMenuState((current) => current.activated ? current : { activated: true, defaultOpen: false })}
          onFocus={() => setMenuState((current) => current.activated ? current : { activated: true, defaultOpen: false })}
          onClick={() => setMenuState({ activated: true, defaultOpen: true })}
          className={`text-muted-foreground hover:text-foreground ${activeInside ? "bg-accent text-foreground" : ""} ${!hasDesktopItems && onMobileRename ? "sm:hidden" : ""}`}
        >
          <MoreHorizontal className="size-4" />
        </IconButton>
      ) : <DropdownMenu defaultOpen={menuState.defaultOpen}>
        {hoverCapable ? (
          <Tooltip>
            <DropdownMenuTrigger render={<TooltipTrigger render={triggerButton} />}>
              <MoreHorizontal className="size-4" />
            </DropdownMenuTrigger>
            <TooltipContent>More channel options</TooltipContent>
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
              <span className="flex-1">Threads</span>
            </DropdownMenuCheckboxItem>
          )}
          {showPinned && (
            <DropdownMenuCheckboxItem
              closeOnClick
              checked={rightPanel === "pinned"}
              onCheckedChange={() => onToggle("pinned")}
            >
              <Pin className="size-4" />
              <span className="flex-1">Pinned messages</span>
            </DropdownMenuCheckboxItem>
          )}
          {onMobileRename && (
            <DropdownMenuItem className="sm:hidden" onClick={onMobileRename}>
              <Pencil className="size-4" />
              <span className="flex-1">{mobileRenameLabel ?? "Rename"}</span>
            </DropdownMenuItem>
          )}
          {(hasLeaveAction || hasDissolveAction || leaveDisabledReason) && (showThreads || showPinned || onMobileRename) && (
            <DropdownMenuSeparator className={!(showThreads || showPinned) ? "sm:hidden" : undefined} />
          )}
          {hasLeaveAction && !leaveDisabledReason && (
            <DropdownMenuItem
              variant="destructive"
              data-testid={tid.groupDmLeave}
              onClick={() => setConfirmTarget({ channel, mode: "leave" })}
            >
              <LogOut className="size-4" />
              <span className="flex-1">Leave</span>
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
              <span className="flex-1">Dissolve group</span>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>)}
      {confirmOpen && (
        <ConfirmDialog
          open
          onOpenChange={(open) => { if (!open && !leaving) setConfirmTarget(null) }}
          title={confirmMode === "dissolve" ? `Dissolve ${channel}?` : `Leave /${channel}?`}
          description={
            confirmMode === "dissolve"
              ? "This permanently deletes the group chat, all messages, and attachments for every member. This action cannot be undone."
              : leaveDescription ?? (kind === "thread"
                ? "You'll stop receiving notifications for new replies."
                : "You'll lose access until you're added back.")
          }
          confirmLabel={confirmMode === "dissolve" ? "Dissolve Group" : "Leave"}
          loadingLabel={confirmMode === "dissolve" ? "Dissolving…" : "Leaving…"}
          loading={leaving}
          confirmDisabled={confirmMode === "dissolve" ? !onDissolve : !onLeave}
          confirmVariant="destructive"
          onConfirm={() => { void confirmAction() }}
        />
      )}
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

function ChannelNotifDropdown({ level, onSetLevel, includeServerDefault = true, inheritedLevel, defaultLabel = "Use default", defaultHint }: {
  level: ChannelNotifLevel
  onSetLevel?: (l: ChannelNotifLevel) => void
  includeServerDefault?: boolean
  inheritedLevel?: NotifLevel
  defaultLabel?: string
  defaultHint?: string
}) {
  const hoverCapable = useHoverCapable()
  const [menuState, setMenuState] = useState<{ activated: boolean; defaultOpen: boolean }>({ activated: false, defaultOpen: false })
  const effectiveLevel: NotifLevel = level === USE_SERVER_DEFAULT
    ? (inheritedLevel ?? "All Messages")
    : level
  const isMuted = effectiveLevel === MUTED_LEVEL
  const isMentionsOnly = effectiveLevel === MENTIONS_LEVEL
  const notifState = isMuted ? "muted" : isMentionsOnly ? "mentions" : "all"
  const inheritedOption = inheritedLevel ? NOTIF_LEVELS.find((l) => l.display === inheritedLevel) : undefined
  const options: { value: ChannelNotifLevel; label: string; hint?: string }[] = [
    ...(includeServerDefault
      ? [{
          value: USE_SERVER_DEFAULT,
          label: defaultLabel,
          hint: defaultHint ?? (inheritedOption ? `Currently: ${inheritedOption.label}` : undefined),
        }]
      : []),
    ...NOTIF_LEVELS.map((l) => ({ value: l.display, label: l.label, hint: l.hint })),
  ]
  const unmuteTarget: ChannelNotifLevel = includeServerDefault && inheritedLevel !== MUTED_LEVEL
    ? USE_SERVER_DEFAULT
    : "All Messages"
  const tooltipLabel = isMuted
    ? "Channel notifications · Muted"
    : isMentionsOnly
      ? "Channel notifications · Mentions & replies"
      : "Channel notifications · Every message"
  const triggerButton = (
    <Button
      variant="ghost"
      size="icon-sm"
      data-notif-state={notifState}
      className={isMuted ? "text-destructive hover:text-destructive" : isMentionsOnly ? "text-foreground" : "text-muted-foreground hover:text-foreground"}
      aria-label="Channel notifications"
    />
  )
  const triggerIcon = <NotifBellGlyph state={notifState} />
  if (!menuState.activated) {
    return (
      <IconButton
        variant="ghost"
        size="icon-sm"
        tooltip={tooltipLabel}
        data-notif-state={notifState}
        className={isMuted ? "text-destructive hover:text-destructive" : isMentionsOnly ? "text-foreground" : "text-muted-foreground hover:text-foreground"}
        aria-label="Channel notifications"
        aria-haspopup="menu"
        aria-expanded={false}
        onPointerEnter={() => setMenuState((current) => current.activated ? current : { activated: true, defaultOpen: false })}
        onFocus={() => setMenuState((current) => current.activated ? current : { activated: true, defaultOpen: false })}
        onClick={() => setMenuState({ activated: true, defaultOpen: true })}
      >
        {triggerIcon}
      </IconButton>
    )
  }
  return (
    <DropdownMenu defaultOpen={menuState.defaultOpen}>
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
          {isMuted ? "Unmute channel" : "Mute channel"}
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
  dialogTitle,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  label: string
  onRename: (name: string) => void | Promise<void>
  freeform?: boolean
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
  const validDraft = freeform ? trimmedDraft.length <= 64 : Boolean(draftPreview.slug)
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
      title={dialogTitle ?? "Rename Thread"}
      mutedTitle={false}
      footer={(
        <>
          <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button size="sm" data-testid={freeform ? tid.groupDmRenameSubmit : undefined} onClick={() => void save()} disabled={!validDraft || !dirty || saving}>Save</Button>
        </>
      )}
    >
      <div className="px-5 pb-4 pt-2">
        <label className="block">
          <div className="mb-2 text-xs font-semibold text-muted-foreground">Name</div>
          <Input
            data-testid={freeform ? tid.groupDmRenameInput : undefined}
            value={draft}
            maxLength={freeform ? 64 : undefined}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(event) => onEnterSubmit(() => { void save() })(event)}
            placeholder={freeform ? "Group name (optional)" : "thread-name"}
            aria-label={freeform ? "Group name" : "Thread name"}
            className="h-10"
            autoFocus
          />
          {!freeform && <SlugHint {...draftPreview} />}
        </label>
      </div>
    </CreateDialogShell>
  )
}
