"use client"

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

const KIND_LABELS: Record<ForwardTarget["kind"], string> = {
  dm: "DM",
  group_dm: "Group",
  channel: "Channel",
  thread: "Thread",
}

function forwardRowInteractiveClass(selected: boolean, disabled: boolean): string {
  return selected
    ? "cursor-pointer bg-sidebar-accent text-foreground"
    : disabled
      ? "cursor-not-allowed text-muted-foreground/60 opacity-60"
      : "cursor-pointer text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
}

function MultiSelectCheckbox({ selected }: { selected: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-slot="picker-row-checkbox"
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-md border transition-colors duration-150",
        selected
          ? "border-primary bg-primary text-primary-foreground"
          : "border-input bg-transparent",
      )}
    >
      {selected ? <Check className="size-3" strokeWidth={3} /> : null}
    </span>
  )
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
  const pillLabel = isChannel ? `/${target.label}` : target.label

  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={selected}
      data-testid={testId ?? `forward-quick-pick-${target.id}`}
      onClick={() => onSelect(target)}
      className={cn(
        "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60",
        selected
          ? "border-primary bg-primary/10 text-foreground ring-1 ring-primary/35"
          : "border-border/80 bg-card text-foreground hover:border-foreground/25 hover:bg-accent/50",
      )}
    >
      {target.kind === "dm" ? (
        <Avatar
          label={target.avatar ?? target.label.slice(0, 1).toUpperCase()}
          seed={target.userId ?? target.id}
          size={18}
        />
      ) : target.kind === "group_dm" ? (
        <GroupDmAvatar members={[...(target.memberPreviews ?? [])]} size={24} />
      ) : target.serverId && target.serverName ? (
        <ServerIcon
          id={target.serverId}
          name={target.serverName}
          initial={target.serverInitial ?? target.serverName.slice(0, 1).toUpperCase()}
          icon={target.serverIcon}
          size={16}
          className="shrink-0 rounded-full"
        />
      ) : (
        <EntityIcon
          kind={target.kind === "thread" ? "thread" : "text"}
          className="size-3.5 shrink-0 text-muted-foreground"
        />
      )}
      {target.isPrivate && (
        <MessageSquareLock className="size-3 shrink-0 text-muted-foreground" aria-hidden />
      )}
      <span className="max-w-36 truncate">{pillLabel}</span>
      {selected && <Check className="size-3.5 shrink-0 text-primary" aria-hidden />}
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
  multiSelect = false,
  disabled: forceDisabled = false,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  testId: string
  multiSelect?: boolean
  disabled?: boolean
  onSelect: (target: ForwardTarget) => void
}) {
  const readOnly = !target.canWrite
  const disabled = readOnly || forceDisabled
  const isServerTarget = target.kind === "channel" || target.kind === "thread"
  const metaLabel = isServerTarget
    ? target.subtitle ?? target.serverName
    : target.kind === "group_dm"
      ? `Group · ${target.subtitle ?? "Group chat"}`
      : target.subtitle ?? "Direct message"

  return (
    <button
      type="button"
      role={multiSelect ? "checkbox" : undefined}
      aria-checked={multiSelect ? selected : undefined}
      disabled={disabled}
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
          {target.readOnlyReason ?? "Read-only"}
        </Badge>
      ) : multiSelect ? (
        <MultiSelectCheckbox selected={selected} />
      ) : selected ? (
        <Check className="size-4 shrink-0 text-primary" aria-hidden />
      ) : (
        <span className="shrink-0 rounded-md bg-muted/60 px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
          {KIND_LABELS[target.kind]}
        </span>
      )}
    </button>
  )
}

export function DmPickerRow({
  target,
  selected,
  multiSelect = false,
  disabled = false,
  testId,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  multiSelect?: boolean
  disabled?: boolean
  testId?: string
  onSelect: (target: ForwardTarget) => void
}) {
  const isGroup = target.kind === "group_dm"
  const isPinned = Boolean(target.pinnedAt)

  return (
    <button
      type="button"
      role={multiSelect ? "checkbox" : undefined}
      aria-checked={multiSelect ? selected : undefined}
      disabled={disabled}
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

      <div className="min-w-0 flex-1 text-left">
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 truncate text-sm leading-snug text-foreground">
            {target.label}
          </span>
          {isGroup && target.memberCount != null && (
            <Badge variant="secondary" className="h-4.5 px-1.5 py-0 leading-none tabular-nums text-muted-foreground">
              {target.memberCount}
            </Badge>
          )}
          {isPinned && (
            <Pin className="size-3 shrink-0 text-primary/80" aria-hidden />
          )}
        </div>
        {target.subtitle && (
          <div className="truncate text-xs leading-snug text-muted-foreground">
            {target.subtitle}
          </div>
        )}
      </div>

      {multiSelect ? (
        <MultiSelectCheckbox selected={selected} />
      ) : selected ? (
        <Check className="size-4 shrink-0 text-primary" aria-hidden />
      ) : null}
    </button>
  )
}

export function ChannelPickerRow({
  target,
  selected,
  multiSelect = false,
  disabled: forceDisabled = false,
  testId,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  multiSelect?: boolean
  disabled?: boolean
  testId?: string
  onSelect: (target: ForwardTarget) => void
}) {
  const readOnly = !target.canWrite
  const disabled = readOnly || forceDisabled

  return (
    <button
      type="button"
      role={multiSelect ? "checkbox" : undefined}
      aria-checked={multiSelect ? selected : undefined}
      disabled={disabled}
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
          {target.readOnlyReason ?? "Read-only"}
        </Badge>
      ) : multiSelect ? (
        <MultiSelectCheckbox selected={selected} />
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
  multiSelect = false,
  disabled: forceDisabled = false,
  testId,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  multiSelect?: boolean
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
        role={multiSelect ? "checkbox" : undefined}
        aria-checked={multiSelect ? selected : undefined}
        disabled={disabled}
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
            aria-label="Pinned"
            className="size-3 shrink-0 text-primary/80"
          />
        )}
        {readOnly ? (
          <Badge variant="secondary" className="h-4.5 shrink-0 px-1.5 text-xs font-normal text-muted-foreground">
            {target.readOnlyReason ?? "Read-only"}
          </Badge>
        ) : multiSelect ? (
          <MultiSelectCheckbox selected={selected} />
        ) : selected ? (
          <Check className="size-3.5 shrink-0 text-primary" aria-hidden />
        ) : null}
      </button>
    </div>
  )
}
