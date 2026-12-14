"use client"

import { useRef, useState, type ReactNode } from "react"
import { ClipboardCheck, ShieldAlert } from "lucide-react"
import type {
  WorkPendingInput,
  WorkPendingInputOption,
} from "@alook/shared"
import { ArrowUpRight, Check, CircleHelp, LoaderCircle, Pointer } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollArea, ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import type { InboxChannelReadAction } from "@/hooks/community/use-inbox-channel-messages"
import { useInboxCardScrollMemory } from "@/hooks/community/use-inbox-card-scroll-memory"
import { useInboxWorkPendingInput } from "@/hooks/community/use-inbox-work-pending-input"
import { formatMessageTime } from "@/lib/community/format-time"
import type {
  InboxUnreadMessagesInput,
  InboxWorkThreadRespondPayload,
  Mention,
  UnreadWorkThread,
} from "@/lib/community/models/inbox"
import type { FileAttachment, ImagePreview, RenderMsg } from "@/lib/community/models/message"
import type { AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import { workThreadHref } from "@/lib/community/navigation/community-route"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { CommunityNavigationLink } from "../community-navigation-link"
import { InboxInlineReply } from "./inbox-inline-reply"
import { InboxDeckCountPill } from "./inbox-unread-indicator"
import styles from "./community-inbox-popover.module.css"

const identityActionClassName = "group/inbox-identity inline-flex h-auto min-h-10 w-fit max-w-full min-w-0 shrink cursor-pointer items-center justify-start gap-2 overflow-visible px-2.5 py-1.5 text-left text-sm whitespace-normal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
const identityStickerStyle = { rotate: "-1deg" } as const
const DENY_ID_RE = /^(deny|reject|decline|cancel|abort|no)(?:$|[_-])/i

function inferOptionApproved(option: WorkPendingInputOption): boolean {
  if (option.style === "danger" || DENY_ID_RE.test(option.id)) return false
  return true
}

function optionButtonVariant(option: WorkPendingInputOption): "default" | "destructive" | "outline" {
  if (option.style === "primary") return "default"
  if (option.style === "danger") return "destructive"
  return "outline"
}

function allowsFreeText(pendingInput: WorkPendingInput): boolean {
  return pendingInput.kind === "approval"
    ? Boolean(pendingInput.allowFreeText)
    : pendingInput.allowFreeText !== false
}

function freeTextPlaceholder(kind: WorkPendingInput["kind"]): string {
  if (kind === "plan") return "Request plan changes…"
  if (kind === "question") return "Type your answer…"
  return "Reply with instructions…"
}

function InboxWorkPendingInputBody({
  pendingInput,
  slimPendingInput,
  loading,
  isActive,
  onOpen,
  onRespond,
}: {
  pendingInput: WorkPendingInput | null
  slimPendingInput: UnreadWorkThread["pendingInput"]
  loading: boolean
  isActive: boolean
  onOpen?: () => void
  onRespond?: (payload: InboxWorkThreadRespondPayload) => Promise<unknown>
}) {
  const [selectedOptionIds, setSelectedOptionIds] = useState<string[]>([])
  const [sendingActionId, setSendingActionId] = useState<string | null>(null)
  const [submitted, setSubmitted] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const inFlightRef = useRef(false)

  if (loading) {
    return (
      <SkeletonGroup role="status" aria-label="Loading Workbench prompt" className="flex flex-col gap-3 py-1">
        <div className="flex items-center gap-2">
          <Skeleton className="size-5 rounded-md" />
          <Skeleton className="h-3.5 w-24 rounded" />
        </div>
        <div className="flex flex-col gap-1.5">
          <Skeleton className="h-4 w-11/12 rounded" />
          <Skeleton className="h-3 w-3/4 rounded opacity-75" />
        </div>
        <div className="flex flex-col gap-1.5 pt-1">
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-10 w-full rounded-lg opacity-80" />
        </div>
      </SkeletonGroup>
    )
  }

  if (!pendingInput) {
    return (
      <div
        data-slot="inbox-work-pending-fallback"
        className="flex flex-col gap-3 py-1"
      >
        <div className="flex items-start gap-2.5">
          <span
            aria-hidden="true"
            className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-md bg-warning/15 text-warning"
          >
            <CircleHelp className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-sm font-medium leading-snug text-foreground">
              {slimPendingInput?.title ?? "Waiting for your input in Workbench"}
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              Open this thread to inspect live progress or answer the agent.
            </p>
          </div>
        </div>
        {onOpen && (
          <div className="flex justify-end">
            <Button
              type="button"
              variant="outline"
              size="sm"
              tabIndex={isActive ? undefined : -1}
              onClick={onOpen}
              className="min-h-10 gap-1.5 px-3 text-xs sm:min-h-8"
            >
              <span>Open in Workbench</span>
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>
    )
  }

  const busy = sendingActionId !== null || submitted
  const controlsDisabled = !isActive || !onRespond || busy

  const sendPayload = async (
    partial: Omit<InboxWorkThreadRespondPayload, "requestId" | "turnId">,
    actionId: string,
  ) => {
    if (controlsDisabled || inFlightRef.current || !onRespond) return
    inFlightRef.current = true
    setSendingActionId(actionId)
    setErrorMessage(null)
    try {
      await onRespond({
        requestId: pendingInput.requestId,
        turnId: pendingInput.turnId,
        ...partial,
      })
      setSubmitted(true)
    } catch (error) {
      setErrorMessage(
        error instanceof Error && error.message.trim()
          ? error.message
          : "Couldn't send response — check your machine is online and retry.",
      )
    } finally {
      inFlightRef.current = false
      setSendingActionId(null)
    }
  }

  const toggleQuestionOption = (optionId: string) => {
    setSelectedOptionIds((prev) =>
      prev.includes(optionId) ? prev.filter((id) => id !== optionId) : [...prev, optionId],
    )
  }

  const submitQuestion = () => {
    const selectedOptions = pendingInput.options.filter((opt) => selectedOptionIds.includes(opt.id))
    if (selectedOptions.length === 0) return
    void sendPayload(
      {
        optionId: selectedOptions[0]!.id,
        text: selectedOptions.map((opt) => opt.label).join("\n"),
      },
      "__question__",
    )
  }

  const kindMeta = pendingInput.kind === "plan"
    ? { Icon: ClipboardCheck, label: "Plan ready" }
    : pendingInput.kind === "approval"
      ? { Icon: ShieldAlert, label: "Approval needed" }
      : { Icon: CircleHelp, label: "Question" }

  const effectiveOptions: readonly WorkPendingInputOption[] = pendingInput.options.length > 0
    ? pendingInput.options
    : pendingInput.kind === "plan"
      ? [
          { id: "approve", label: "Approve plan", style: "primary" },
          { id: "reject", label: "Reject plan", style: "danger" },
        ]
      : pendingInput.kind === "approval"
        ? [
            { id: "approve", label: "Approve", style: "primary" },
            { id: "deny", label: "Deny", style: "danger" },
          ]
        : []

  const normalizedTitle = pendingInput.title.trim()
  const normalizedDescription = pendingInput.description?.trim() ?? ""
  const normalizedTarget = pendingInput.target?.trim() ?? ""
  const showTarget = Boolean(
    normalizedTarget
    && normalizedTarget !== normalizedTitle
    && normalizedTarget !== normalizedDescription,
  )

  return (
    <div
      data-slot="inbox-work-pending-input"
      data-kind={pendingInput.kind}
      className="flex flex-col gap-1.5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            aria-hidden="true"
            className="grid size-5 shrink-0 place-items-center rounded-md bg-warning/15 text-warning"
          >
            <kindMeta.Icon className="size-3" />
          </span>
          <span className="text-xs font-semibold text-foreground">{kindMeta.label}</span>
          {pendingInput.toolName && (
            <span className="inline-flex h-5 items-center rounded bg-muted px-1.5 font-mono text-xs text-muted-foreground">
              {pendingInput.toolName}
            </span>
          )}
        </div>
        {submitted && (
          <span className="text-xs text-muted-foreground">Response sent…</span>
        )}
      </div>

      <div className="space-y-0.5">
        <p className="text-sm font-medium leading-snug text-foreground">{pendingInput.title}</p>
        {pendingInput.description && (
          <p className="whitespace-pre-wrap wrap-break-word text-xs leading-relaxed text-muted-foreground">
            {pendingInput.description}
          </p>
        )}
        {showTarget && (
          <ScrollArea className="max-h-24 rounded-lg border border-border/75 bg-muted/45">
            <pre className="px-2.5 py-1.5 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-break-word text-foreground/90">
              {pendingInput.target}
            </pre>
          </ScrollArea>
        )}
      </div>

      {pendingInput.kind === "question" ? (
        effectiveOptions.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-col gap-1.5" role="group" aria-label={pendingInput.title}>
              {effectiveOptions.map((opt) => {
                const selected = selectedOptionIds.includes(opt.id)
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={selected}
                    tabIndex={isActive ? undefined : -1}
                    disabled={controlsDisabled}
                    data-testid={`inbox-work-pending-option-${opt.id}`}
                    onClick={() => toggleQuestionOption(opt.id)}
                    className={cn(
                      "flex min-h-11 w-full cursor-pointer items-start gap-2 rounded-xl border px-3 py-1.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-8",
                      selected
                        ? "border-primary/60 bg-primary/10 text-foreground"
                        : "border-border/75 bg-foreground/2.5 text-foreground hover:bg-accent/55 dark:bg-white/3",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className={cn(
                        "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border",
                        selected
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-border bg-background/60",
                      )}
                    >
                      {selected && <Check className="size-3" />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-medium leading-snug">{opt.label}</span>
                      {opt.description && (
                        <span className="mt-0.5 block text-xs leading-snug text-muted-foreground">
                          {opt.description}
                        </span>
                      )}
                    </span>
                  </button>
                )
              })}
            </div>
            <div className="flex items-center justify-end">
              <Button
                type="button"
                size="sm"
                tabIndex={isActive ? undefined : -1}
                disabled={selectedOptionIds.length === 0 || controlsDisabled}
                data-testid="inbox-work-pending-submit"
                onClick={submitQuestion}
                className="h-10 min-h-10 shrink-0 px-3 text-xs sm:h-8 sm:min-h-0"
              >
                {sendingActionId === "__question__" ? "Sending…" : "Send answer"}
              </Button>
            </div>
          </div>
        ) : null
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {effectiveOptions.map((opt) => (
            <Button
              key={opt.id}
              type="button"
              size="sm"
              tabIndex={isActive ? undefined : -1}
              variant={optionButtonVariant(opt)}
              disabled={controlsDisabled}
              data-testid={`inbox-work-pending-option-${opt.id}`}
              onClick={() => {
                void sendPayload(
                  {
                    optionId: opt.id,
                    approved: inferOptionApproved(opt),
                  },
                  opt.id,
                )
              }}
              className="h-11 min-h-11 px-3 text-xs sm:h-8 sm:min-h-0"
            >
              {sendingActionId === opt.id ? "Sending…" : opt.label}
            </Button>
          ))}
        </div>
      )}

      {errorMessage && (
        <p role="alert" className="text-xs font-medium text-destructive">
          {errorMessage}
        </p>
      )}
    </div>
  )
}

export function InboxWorkThreadCard({
  workThread,
  isActive,
  isPreviewOnly,
  viewerUserId,
  mentions,
  renderUnreadMessages,
  onOpen,
  onMarkChannelRead,
  onSendWorkTurn,
  onRespondWorkInput,
  onCopyMessage,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
  read,
  getScrollOffset,
  onScrollOffsetChange,
}: {
  workThread: UnreadWorkThread
  isActive: boolean
  isPreviewOnly: boolean
  viewerUserId?: string | null
  mentions: Mention[]
  renderUnreadMessages: (input: InboxUnreadMessagesInput) => ReactNode
  onOpen?: (workThread: UnreadWorkThread) => void
  onMarkChannelRead?: (channelId: string, throughSeq: number) => Promise<unknown>
  onSendWorkTurn?: (channelId: string, content: string, nonce: string) => Promise<unknown>
  onRespondWorkInput?: (channelId: string, payload: InboxWorkThreadRespondPayload) => Promise<unknown>
  onCopyMessage?: (message: RenderMsg, selectedText?: string) => void
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  read?: InboxChannelReadAction
  getScrollOffset?: () => number
  onScrollOffsetChange?: (scrollTop: number) => void
}) {
  const title = workThread.title || "New thread"
  const timestamp = workThread.lastMessageAt ? formatMessageTime(workThread.lastMessageAt) : ""
  const href = workThreadHref(workThread.channelId)
  const { viewportRef, handleScroll } = useInboxCardScrollMemory({
    active: isActive && !isPreviewOnly,
    getSavedOffset: getScrollOffset,
    onSaveOffset: onScrollOffsetChange,
  })
  const { pendingInput, loading: loadingPendingInput } = useInboxWorkPendingInput(
    workThread,
    isActive && !isPreviewOnly,
  )

  const pendingRead = read?.status === "pending"
  const throughSeq = workThread.lastUnreadSeq
  const markRead = (seq: number) => {
    if (!pendingRead) void onMarkChannelRead?.(workThread.channelId, seq).catch(() => undefined)
  }

  const openHandler = onOpen ? () => onOpen(workThread) : undefined

  const activePendingForReply = pendingInput
    ?? (workThread.pendingInput && workThread.pendingInput.kind !== "approval"
      ? {
          requestId: workThread.pendingInput.requestId,
          turnId: workThread.pendingInput.turnId,
          kind: workThread.pendingInput.kind,
          title: workThread.pendingInput.title,
          options: [],
          createdAt: workThread.lastMessageAt,
        }
      : null)

  const showNeedsInputFreeText = Boolean(
    workThread.needsInput
    && onRespondWorkInput
    && activePendingForReply
    && allowsFreeText(activePendingForReply),
  )
  const showFollowUpComposer = Boolean(!workThread.needsInput && onSendWorkTurn)
  const showFooter = showNeedsInputFreeText || showFollowUpComposer

  return (
    <article
      data-testid={tid.inboxUnreadCard(workThread.channelId)}
      data-slot="inbox-deck-card"
      data-work-thread="true"
      data-work-needs-input={workThread.needsInput ? "true" : undefined}
      className={cn(
        "flex h-full min-h-0 flex-col overflow-hidden rounded-3xl text-card-foreground",
        styles.deckCard,
      )}
    >
      <header
        data-slot="inbox-card-header"
        data-expanded="true"
        className="flex min-w-0 shrink-0 items-center justify-between gap-2 px-3.5 pt-2.5 pb-1.5"
      >
        <div className="min-w-0 flex-1">
          <Badge
            variant="outline"
            style={identityStickerStyle}
            className={identityActionClassName}
            render={(
              <CommunityNavigationLink
                data-testid={tid.inboxUnreadWorkThread(workThread.channelId)}
                tabIndex={isActive ? undefined : -1}
                href={href}
                onActivate={() => onOpen?.(workThread)}
              />
            )}
          >
            <span
              aria-hidden="true"
              className="grid size-8 shrink-0 place-items-center rounded-lg bg-secondary text-foreground"
            >
              <Pointer className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-center gap-1 text-sm font-medium leading-snug text-foreground">
                <span className="truncate" title={title}>{title}</span>
                <ArrowUpRight
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-hover/inbox-identity:translate-x-0.5 group-hover/inbox-identity:-translate-y-0.5 group-hover/inbox-identity:text-foreground group-focus-visible/inbox-identity:text-foreground motion-reduce:transition-none"
                />
              </span>
              <span className="flex min-w-0 items-center gap-1 text-xs font-normal leading-snug text-muted-foreground">
                <span className="shrink-0">Workbench</span>
                {timestamp && (
                  <span className="hidden min-w-0 truncate sm:inline" suppressHydrationWarning>
                    · {timestamp}
                  </span>
                )}
              </span>
            </span>
          </Badge>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {workThread.needsInput ? (
            <span
              data-testid={tid.inboxWorkNeedsInputBadge(workThread.channelId)}
              data-slot="inbox-work-needs-input-badge"
              className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-warning/15 px-2 text-xs font-medium leading-none text-warning"
            >
              <CircleHelp className="size-3 shrink-0" aria-hidden="true" />
              <span>Needs input</span>
            </span>
          ) : (
            <>
              <InboxDeckCountPill count={workThread.unreadCount ?? 0} />
              <IconButton
                variant="secondary"
                size="icon"
                tabIndex={isActive ? undefined : -1}
                className="relative size-8 shrink-0 rounded-full focus-visible:ring-inset"
                data-testid={tid.inboxMarkChannelRead(workThread.channelId)}
                tooltip={`Mark ${title} read`}
                disabled={!onMarkChannelRead || throughSeq <= 0 || pendingRead}
                onClick={() => markRead(throughSeq)}
              >
                {pendingRead ? (
                  <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" />
                ) : (
                  <Check className="size-4" />
                )}
              </IconButton>
            </>
          )}
        </div>
      </header>
      {read?.status === "error" && (
        <div
          role="alert"
          className="mx-3.5 mb-1 flex shrink-0 items-center justify-between gap-2 rounded-xl bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
        >
          <span>Couldn&apos;t update read status</span>
          <Button
            variant="ghost"
            size="sm"
            tabIndex={isActive ? undefined : -1}
            className="h-7 px-2 text-xs text-destructive hover:bg-destructive/12 hover:text-destructive"
            aria-label={`Retry marking ${title} read`}
            onClick={() => markRead(read.throughSeq)}
          >
            Retry
          </Button>
        </div>
      )}
      <ScrollAreaRoot
        data-slot="inbox-card-preview"
        className="min-h-0 flex-1 overflow-hidden"
      >
        <ScrollAreaViewport
          ref={viewportRef}
          onScroll={handleScroll}
          className={cn(
            "h-full overflow-x-hidden overflow-y-auto",
            styles.deckCardScroll,
          )}
        >
          <ScrollAreaContent className="px-3.5 pt-1 pb-6">
            {!isPreviewOnly && (
              workThread.needsInput ? (
                <InboxWorkPendingInputBody
                  pendingInput={pendingInput}
                  slimPendingInput={workThread.pendingInput}
                  loading={loadingPendingInput}
                  isActive={isActive}
                  onOpen={openHandler}
                  onRespond={
                    onRespondWorkInput
                      ? (payload) => onRespondWorkInput(workThread.channelId, payload)
                      : undefined
                  }
                />
              ) : (
                <section aria-label={`Unread updates in ${title}`} className="min-w-0">
                  {renderUnreadMessages({
                    channelId: workThread.channelId,
                    throughSeq,
                    mentions,
                    viewerUserId,
                    onCopyMessage,
                    onPreviewImage,
                    onPreviewAttachment,
                    onOpenPage,
                  })}
                </section>
              )
            )}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        {isActive && <ScrollBar orientation="vertical" className="right-1 py-2" />}
      </ScrollAreaRoot>
      {showFooter && (
        <div
          data-slot="inbox-card-footer"
          className="min-w-0 shrink-0 px-3 pt-1 pb-3"
        >
          {isActive ? (
            showNeedsInputFreeText && activePendingForReply && onRespondWorkInput ? (
              <InboxInlineReply
                placeholder={freeTextPlaceholder(activePendingForReply.kind)}
                inputLabel={`Respond to ${title}`}
                inputTestId={tid.inboxReplyInput(workThread.channelId)}
                sendTestId={tid.inboxReplySend(workThread.channelId)}
                disabled={false}
                onSend={async (content) => {
                  await onRespondWorkInput(workThread.channelId, {
                    requestId: activePendingForReply.requestId,
                    turnId: activePendingForReply.turnId,
                    ...(activePendingForReply.kind === "question" ? {} : { approved: false }),
                    text: content,
                  })
                }}
              />
            ) : onSendWorkTurn ? (
              <InboxInlineReply
                placeholder="Follow up in Workbench…"
                inputLabel={`Send follow-up in ${title}`}
                inputTestId={tid.inboxReplyInput(workThread.channelId)}
                sendTestId={tid.inboxReplySend(workThread.channelId)}
                disabled={false}
                onSend={async (content, nonce) => {
                  await onSendWorkTurn(workThread.channelId, content, nonce)
                }}
              />
            ) : null
          ) : (
            <div
              aria-hidden="true"
              className="h-12 rounded-(--community-composer-top-radius) bg-muted ring-1 ring-border/40"
            />
          )}
        </div>
      )}
    </article>
  )
}
