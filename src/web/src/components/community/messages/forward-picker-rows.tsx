"use client"

import * as m from "#paraglide/messages"
import { common_label_pinned } from "#paraglide/messages/common_label_pinned"
import { community_members_perm_read_only } from "#paraglide/messages/community_members_perm_read_only"
import {
  Check,
  MessageSquareLock,
  Pin,
} from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { FORUM_SIDEBAR_ROW_HEIGHT } from "@/components/community/channels/sidebar/forum-sidebar-thread-row"
import { EntityIcon } from "@/components/community/entity-icon"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { ServerIcon } from "@/components/community/server-icon"
import { Badge } from "@/components/ui/badge"
import type { ForwardTarget } from "@/hooks/community/use-forward-picker"
import { cn } from "@/lib/utils"

const KIND_LABELS: Record<ForwardTarget["kind"], () => string> = {
  dm: m.community_shell_quick_switcher_kind_dm,
  group_dm: m.community_shell_quick_switcher_kind_group,
  channel: m.community_onboarding_privacy_channel_label,
  thread: m.home_demo_thread_title,
}

function forwardRowInteractiveClass(selected: boolean, disabled: boolean): string {
  return selected
    ? "cursor-pointer bg-sidebar-accent text-foreground"
    : disabled
      ? "cursor-not-allowed text-muted-foreground/60 opacity-60"
      : "cursor-pointer text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
}

export function QuickPickPill({
  target,
  selected,
  disabled = false,
  testId,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  disabled?: boolean
  testId?: string
  onSelect: (target: ForwardTarget) => void
}) {
  const isChannel = target.kind === "channel"
  const tileLabel = isChannel ? `/${target.label}` : target.label
  const isCircularAvatar = target.kind === "dm" || Boolean(target.serverId && target.serverName)

  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      data-slot="quick-pick-tile"
      data-testid={testId ?? `forward-quick-pick-${target.id}`}
      onClick={() => onSelect(target)}
      className={cn(
        "group flex w-18 shrink-0 cursor-pointer flex-col items-center gap-1.5",
        "whitespace-nowrap rounded-xl px-1 py-1 text-center transition-colors duration-150",
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        "disabled:cursor-not-allowed disabled:opacity-60 hover:bg-accent/50",
      )}
    >
      <span className="relative grid size-10 shrink-0 place-items-center">
        <span
          className={cn(
            "grid size-10 place-items-center overflow-hidden transition-shadow duration-150",
            isCircularAvatar ? "rounded-full" : "rounded-xl",
            selected && "ring-2 ring-primary ring-offset-2 ring-offset-popover",
          )}
        >
          {target.kind === "dm" ? (
            <Avatar
              label={target.avatar ?? target.label.slice(0, 1).toUpperCase()}
              seed={target.userId ?? target.id}
              size={40}
            />
          ) : target.kind === "group_dm" ? (
            <GroupDmAvatar members={[...(target.memberPreviews ?? [])]} size={40} />
          ) : target.serverId && target.serverName ? (
            <ServerIcon
              id={target.serverId}
              name={target.serverName}
              initial={target.serverInitial ?? target.serverName.slice(0, 1).toUpperCase()}
              icon={target.serverIcon}
              size={40}
              className="shrink-0 rounded-full"
            />
          ) : (
            <span className="grid size-10 place-items-center rounded-xl bg-muted/70 text-muted-foreground">
              <EntityIcon
                kind={target.kind === "thread" ? "thread" : "text"}
                className="size-4.5"
              />
            </span>
          )}
        </span>
        {selected ? (
          <span
            aria-hidden="true"
            className={cn(
              "absolute -right-0.5 -bottom-0.5 grid size-4.5 place-items-center",
              "rounded-full bg-primary text-primary-foreground ring-2 ring-popover",
            )}
          >
            <Check className="size-2.5" strokeWidth={3} />
          </span>
        ) : target.isPrivate ? (
          <span
            aria-hidden="true"
            className={cn(
              "absolute -right-0.5 -bottom-0.5 grid size-4.5 place-items-center",
              "rounded-full bg-popover text-muted-foreground ring-1 ring-border/70",
            )}
          >
            <MessageSquareLock className="size-2.5" />
          </span>
        ) : null}
      </span>
      <span
        className={cn(
          "w-full truncate text-xs leading-snug transition-colors duration-150",
          selected
            ? "font-semibold text-foreground"
            : "font-medium text-foreground/80 group-hover:text-foreground",
        )}
      >
        {tileLabel}
      </span>
    </button>
  )
}

function QuickPickLeading({ target, active }: { target: ForwardTarget; active: boolean }) {
  if (target.kind === "dm") {
    return (
      <span className="flex size-8 shrink-0 items-center justify-center">
        <Avatar
          label={target.avatar ?? target.label.slice(0, 1).toUpperCase()}
          seed={target.userId ?? target.id}
          size={32}
          ringColor="var(--sidebar)"
        />
      </span>
    )
  }
  if (target.kind === "group_dm") {
    return (
      <span className="flex size-8 shrink-0 items-center justify-center">
        <GroupDmAvatar members={[...(target.memberPreviews ?? [])]} size={32} />
      </span>
    )
  }
  const iconClass = cn(
    "size-4 shrink-0 transition-colors duration-150",
    active ? "text-foreground" : "text-muted-foreground",
  )
  return (
    <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-border/50 bg-background/60">
      {target.isPrivate ? (
        <MessageSquareLock className={iconClass} aria-hidden />
      ) : (
        <EntityIcon kind={target.kind === "thread" ? "thread" : "text"} className={iconClass} />
      )}
    </span>
  )
}

export function QuickPickRow({
  target,
  selected,
  testId,
  disabled: forceDisabled = false,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  testId: string
  disabled?: boolean
  onSelect: (target: ForwardTarget) => void
}) {
  const readOnly = !target.canWrite
  const disabled = readOnly || forceDisabled
  const isServerTarget = target.kind === "channel" || target.kind === "thread"
  const metaLabel = isServerTarget
    ? target.subtitle ?? target.serverName
    : target.kind === "group_dm"
      ? m.community_messages_forward_group_meta({
        count: target.subtitle ?? m.community_shell_inbox_group_chat(),
      })
      : target.subtitle ?? m.community_shell_quick_switcher_dm()

  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      data-slot="forward-dm-row"
      data-testid={testId}
      data-selected={selected ? "true" : undefined}
      onClick={() => onSelect(target)}
      className={cn(
        "group flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-1.5 text-left transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        forwardRowInteractiveClass(selected, disabled),
      )}
    >
      <QuickPickLeading target={target} active={selected} />

      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate text-sm leading-snug font-medium text-foreground">
            {target.label}
          </span>
          {target.pinnedAt && (
            <Pin className="size-3 shrink-0 text-primary/80" aria-hidden />
          )}
        </span>
        {metaLabel && (
          <span className="flex min-w-0 items-center gap-1.5 text-xs leading-tight text-muted-foreground">
            {isServerTarget && target.serverId && target.serverName && (
              <ServerIcon
                id={target.serverId}
                name={target.serverName}
                initial={target.serverInitial ?? target.serverName.slice(0, 1).toUpperCase()}
                icon={target.serverIcon}
                size={14}
                className="shrink-0 rounded-sm"
              />
            )}
            <span className="truncate">{metaLabel}</span>
          </span>
        )}
      </span>

      {readOnly ? (
        <Badge variant="secondary" className="h-5 shrink-0 px-1.5 text-xs font-normal text-muted-foreground">
          {target.readOnlyReason ?? community_members_perm_read_only()}
        </Badge>
      ) : selected ? (
        <Check className="size-4 shrink-0 text-primary" aria-hidden />
      ) : (
        <span className="shrink-0 rounded-md bg-muted/60 px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
          {KIND_LABELS[target.kind]()}
        </span>
      )}
    </button>
  )
}

export function DmPickerRow({
  target,
  selected,
  disabled = false,
  testId,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  disabled?: boolean
  testId?: string
  onSelect: (target: ForwardTarget) => void
}) {
  const isGroup = target.kind === "group_dm"
  const isPinned = Boolean(target.pinnedAt)

  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      data-slot="forward-dm-row"
      data-testid={testId ?? `forward-target-${target.id}`}
      data-selected={selected ? "true" : undefined}
      onClick={() => onSelect(target)}
      className={cn(
        "flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-left transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60",
        selected
          ? "bg-sidebar-accent text-foreground"
          : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
      )}
    >
      {isGroup ? (
        <GroupDmAvatar members={[...(target.memberPreviews ?? [])]} size={32} />
      ) : (
        <Avatar
          label={target.avatar ?? target.label.slice(0, 1).toUpperCase()}
          seed={target.userId ?? target.id}
          size={32}
          ringColor="var(--sidebar)"
        />
      )}

      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
        <span className="min-w-0 truncate text-sm leading-snug font-medium text-foreground">
          {target.label}
        </span>
        {isPinned && (
          <Pin className="size-3 shrink-0 text-primary/80" aria-hidden />
        )}
      </div>

      {selected ? <Check className="size-4 shrink-0 text-primary" aria-hidden /> : null}
    </button>
  )
}

export function ChannelPickerRow({
  target,
  selected,
  disabled: forceDisabled = false,
  testId,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  disabled?: boolean
  testId?: string
  onSelect: (target: ForwardTarget) => void
}) {
  const readOnly = !target.canWrite
  const disabled = readOnly || forceDisabled

  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      data-slot="forward-channel-row"
      data-testid={testId ?? `forward-target-${target.id}`}
      data-active={selected ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      onClick={() => onSelect(target)}
      className={cn(
        "group relative flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm transition-colors duration-150 select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        forwardRowInteractiveClass(selected, disabled),
      )}
    >
      <span className="pointer-events-none grid size-5 shrink-0 place-items-center opacity-70">
        <EntityIcon kind="text" className="size-4" />
      </span>
      <span className="min-w-0 flex-1 truncate font-semibold">
        {target.label}
      </span>
      {readOnly ? (
        <Badge variant="secondary" className="h-5 shrink-0 px-1.5 text-xs font-normal text-muted-foreground">
          {target.readOnlyReason ?? community_members_perm_read_only()}
        </Badge>
      ) : selected ? (
        <Check className="size-4 shrink-0 text-primary" aria-hidden />
      ) : null}
    </button>
  )
}

export function ForumParentRow({ id, label }: { id: string; label: string }) {
  return (
    <div
      data-slot="forward-forum-parent-row"
      data-testid={`forward-forum-parent-${id}`}
      className="flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm text-muted-foreground select-none"
    >
      <span className="pointer-events-none grid size-5 shrink-0 place-items-center opacity-70">
        <EntityIcon kind="forum" className="size-4" />
      </span>
      <span className="min-w-0 flex-1 truncate font-semibold">
        {label}
      </span>
    </div>
  )
}

export function ThreadPickerRow({
  target,
  selected,
  disabled: forceDisabled = false,
  testId,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  disabled?: boolean
  testId?: string
  onSelect: (target: ForwardTarget) => void
}) {
  const readOnly = !target.canWrite
  const disabled = readOnly || forceDisabled
  const isPinned = Boolean(target.pinnedAt)

  return (
    <div className="relative" style={{ height: FORUM_SIDEBAR_ROW_HEIGHT }}>
      <button
        type="button"
        disabled={disabled}
        aria-pressed={selected}
        data-slot="forward-thread-row"
        data-testid={testId ?? `forward-target-${target.id}`}
        data-active={selected ? "true" : undefined}
        data-selected={selected ? "true" : undefined}
        data-pinned={isPinned ? "true" : undefined}
        onClick={() => onSelect(target)}
        style={{ height: FORUM_SIDEBAR_ROW_HEIGHT }}
        className={cn(
          "relative ml-4 flex w-[calc(100%-1rem)] min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-xs font-medium transition-colors duration-150 select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
          forwardRowInteractiveClass(selected, disabled),
        )}
      >
        <span className="min-w-0 flex-1 truncate">
          {target.label}
        </span>
        {isPinned && (
          <Pin
            aria-label={common_label_pinned()}
            className="size-3 shrink-0 text-primary/80"
          />
        )}
        {readOnly ? (
          <Badge variant="secondary" className="h-4.5 shrink-0 px-1.5 text-xs font-normal text-muted-foreground">
            {target.readOnlyReason ?? community_members_perm_read_only()}
          </Badge>
        ) : selected ? (
          <Check className="size-3.5 shrink-0 text-primary" aria-hidden />
        ) : null}
      </button>
    </div>
  )
}
