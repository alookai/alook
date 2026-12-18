"use client"

import { useRef, useState } from "react"
import { WORK_THREAD_TITLE_MAX_LENGTH } from "@alook/shared"
import { Pencil, Pointer } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Avatar } from "@/components/community/community-avatar"
import { DateDivider } from "@/components/community/dividers"
import { MessageBody } from "@/components/community/messages/markdown/message-body"
import { MessageAuthorLine } from "@/components/community/messages/message-author-line"
import { Input } from "@/components/ui/input"
import { isImeComposingKeyEvent } from "@/hooks/community/use-work-escape-stop"
import { compactRuntimeLabel, formatWorkTurnMetadata } from "@/lib/community/bots/runtime-label"
import { formatDateLabel, formatMessageTime } from "@/lib/community/format-time"
import { cn } from "@/lib/utils"
import { WorkRunningBars } from "./work-running-bars"
import { WorkLiveAvatar, WorkTurnRow } from "./work-thread-view-sections"

export function WorkThreadFramelessTitleInput({
  value,
  onChange,
  onCommit,
  onCancel,
  className,
  placeholder = "New thread",
  testId,
  slot,
}: {
  value: string
  onChange: (value: string) => void
  onCommit: () => void
  onCancel: () => void
  className?: string
  placeholder?: string
  testId?: string
  slot?: string
}) {
  const settledRef = useRef(false)
  const commitOnce = () => {
    if (settledRef.current) return
    settledRef.current = true
    onCommit()
  }
  const cancelOnce = () => {
    if (settledRef.current) return
    settledRef.current = true
    onCancel()
  }
  return (
    <Input
      variant="frameless"
      data-slot={slot}
      data-testid={testId}
      aria-label="Rename thread"
      placeholder={placeholder}
      value={value}
      maxLength={WORK_THREAD_TITLE_MAX_LENGTH}
      autoFocus
      onChange={(e) => onChange(e.target.value)}
      onBlur={commitOnce}
      onKeyDown={(e) => {
        if (isImeComposingKeyEvent(e)) return
        if (e.key === "Enter") {
          e.preventDefault()
          commitOnce()
        } else if (e.key === "Escape") {
          e.preventDefault()
          e.stopPropagation()
          cancelOnce()
        }
      }}
      className={cn("box-border block py-0 font-semibold tracking-tight text-foreground", className)}
    />
  )
}

export function WorkThreadHero({
  runtime,
  compactRuntime,
  title,
  description,
  disabled = false,
  iconTestId = "work-thread-empty-icon",
  ariaLabel,
  iconTitle,
  onOpenRuntimePicker,
  renameValue,
  renameScopeKey = "",
  forceCloseRename = false,
  onRenameTitle,
  onRenamingChange,
}: {
  runtime: string | null | undefined
  compactRuntime: string
  title: string
  description: string
  disabled?: boolean
  iconTestId?: string
  ariaLabel?: string
  iconTitle?: string
  onOpenRuntimePicker?: () => void
  renameValue?: string
  renameScopeKey?: string
  forceCloseRename?: boolean
  onRenameTitle?: (nextTitle: string) => void
  onRenamingChange?: (active: boolean) => void
}) {
  const [editState, setEditState] = useState<{ scopeKey: string; active: boolean; draft: string }>({
    scopeKey: renameScopeKey,
    active: false,
    draft: "",
  })
  const canRename = Boolean(onRenameTitle)
  const isEditing = canRename && !forceCloseRename && editState.scopeKey === renameScopeKey && editState.active

  const startEditing = () => {
    if (!canRename) return
    setEditState({ scopeKey: renameScopeKey, active: true, draft: renameValue ?? title })
    onRenamingChange?.(true)
  }

  const cancelEditing = () => {
    setEditState({ scopeKey: renameScopeKey, active: false, draft: "" })
    onRenamingChange?.(false)
  }

  const commitEditing = () => {
    const nextTitle = editState.draft.trim()
    setEditState({ scopeKey: renameScopeKey, active: false, draft: "" })
    onRenamingChange?.(false)
    const currentValue = (renameValue ?? title).trim()
    if (nextTitle && nextTitle !== currentValue) {
      onRenameTitle?.(nextTitle)
    }
  }

  return (
    <div data-slot="work-thread-hero" className="flex w-full flex-col items-start gap-2 py-4">
      <button
        type="button"
        data-slot="work-empty-icon"
        data-testid={iconTestId}
        disabled={disabled || !onOpenRuntimePicker}
        aria-label={ariaLabel ?? `Agent settings (${compactRuntime})`}
        title={iconTitle ?? (disabled ? compactRuntime : "Change model or effort")}
        onClick={onOpenRuntimePicker}
        className="grid size-12 cursor-pointer place-items-center rounded-xl bg-secondary text-foreground transition-transform active:translate-y-0.5 disabled:cursor-default disabled:active:translate-y-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        {runtime ? (
          <ProviderLogo provider={runtime} className="size-6" />
        ) : (
          <Pointer className="size-6" aria-hidden="true" />
        )}
      </button>
      {isEditing ? (
        <WorkThreadFramelessTitleInput
          slot="work-thread-hero-title-input"
          testId="work-thread-hero-title-input"
          value={editState.draft}
          onChange={(draft) => setEditState({ scopeKey: renameScopeKey, active: true, draft })}
          onCommit={commitEditing}
          onCancel={cancelEditing}
          className="h-6 max-w-xl text-base leading-6"
        />
      ) : canRename ? (
        <div className="group/hero-title flex h-6 w-full max-w-xl min-w-0 items-center gap-1.5">
          <button
            type="button"
            data-slot="work-thread-hero-title"
            data-testid="work-thread-hero-title"
            title="Click to rename"
            onClick={startEditing}
            className="min-w-0 cursor-text truncate rounded-sm px-0 py-0 text-left text-base font-semibold leading-6 tracking-tight text-foreground transition-colors hover:text-foreground/85 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            {title}
          </button>
          <Pencil
            aria-hidden="true"
            className="pointer-events-none size-3.5 shrink-0 text-muted-foreground/60 opacity-0 transition-opacity [@media(hover:hover)_and_(pointer:fine)]:group-hover/hero-title:opacity-100 group-focus-within/hero-title:opacity-100"
          />
        </div>
      ) : (
        <p
          data-slot="work-thread-hero-title"
          className="h-6 max-w-xl truncate text-base font-semibold leading-6 tracking-tight text-foreground"
        >
          {title}
        </p>
      )}
      <p className="max-w-md text-xs text-muted-foreground">
        {description}
      </p>
    </div>
  )
}

export function WorkDraftOptimisticStream({
  author,
  content,
  attachmentNames,
  createdAt,
  runtime,
  model,
  effort,
  heroTitle,
  heroDescription,
}: {
  author: { id: string; name?: string | null; avatar?: string | null }
  content: string
  attachmentNames: readonly string[]
  createdAt: string
  runtime: string
  model: string | null
  effort: string | null
  heroTitle?: string
  heroDescription?: string
}) {
  const workMeta = formatWorkTurnMetadata(model, effort)
  const compactRuntime = compactRuntimeLabel(runtime)
  const dateLabel = createdAt ? formatDateLabel(createdAt) : ""
  return (
    <div data-testid="work-draft-optimistic-stream" className="flex flex-col pb-6">
      {heroTitle && heroDescription && (
        <div className="flow-root" data-message-row-key="leading">
          <div className="flex flex-col gap-2 py-4">
            <WorkThreadHero
              runtime={runtime}
              compactRuntime={compactRuntime}
              title={heroTitle}
              description={heroDescription}
              disabled
            />
          </div>
        </div>
      )}
      {heroTitle && heroDescription && dateLabel && (
        <div className="flow-root py-2 *:my-0" data-message-row-key="date:optimistic">
          <DateDivider label={dateLabel} />
        </div>
      )}
      <div data-testid="work-draft-optimistic-user-message" className="flow-root py-2">
        <WorkTurnRow
          avatar={
            <div className="shrink-0 self-start">
              <Avatar label={author.avatar ?? author.name ?? "Y"} seed={author.id} size={40} />
            </div>
          }
        >
          <div className="relative flex min-w-0 items-baseline gap-2">
            <MessageAuthorLine
              authorName={author.name || "You"}
              color="var(--foreground)"
              variant="message"
              timestamp={formatMessageTime(createdAt)}
              timestampProps={{ dateTime: createdAt }}
            />
          </div>
          <div className="min-w-0">
            {content && <MessageBody text={content} authorId={author.id} perspective="sender" />}
            {attachmentNames.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {attachmentNames.map((name, idx) => (
                  <span
                    key={`${name}-${idx}`}
                    className="inline-flex max-w-56 items-center truncate rounded-md border border-border/60 bg-muted/60 px-2 py-0.5 font-mono text-xs text-muted-foreground"
                  >
                    {name}
                  </span>
                ))}
              </div>
            )}
          </div>
        </WorkTurnRow>
      </div>
      <div data-testid="work-draft-optimistic-live-turn" className="alook-work-turn-enter flow-root pt-4 pb-0">
        <WorkTurnRow avatar={<WorkLiveAvatar runtime={runtime} loading />}>
          <div data-slot="work-turn-header" className="relative flex h-6 min-w-0 items-center gap-2">
            <MessageAuthorLine
              authorName={compactRuntime}
              color="var(--foreground)"
              metadata={workMeta.label}
              metadataTitle={workMeta.title}
              variant="message"
            />
            <span
              data-testid="work-live-status"
              data-state="working"
              className="inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full bg-muted/75 px-2 font-sans text-xs font-medium leading-none whitespace-nowrap text-foreground/80 select-none dark:bg-muted/65"
            >
              <WorkRunningBars size="sm" tone="muted" align="center" className="h-2.5" />
              <span data-slot="work-live-status-label" className="leading-none">Reading</span>
            </span>
          </div>
        </WorkTurnRow>
      </div>
    </div>
  )
}
