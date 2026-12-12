"use client"

import { memo, useCallback, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import { isPresenceOnline, WORK_THREAD_TITLE_MAX_LENGTH, type WorkThreadSummary } from "@alook/shared"
import { AlertCircle, GitBranch, MoreHorizontal, Pencil, Trash2 } from "lucide-react"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { PresenceStatus } from "@/components/community/presence-status"
import { ConversationSurface } from "@/components/community/channels/conversation-surface"
import { buildMessageListProps } from "@/components/community/channels/build-message-list-props"
import { MessageHeader, MessageHeaderMobileBack } from "@/components/community/channels/message-header"
import { Composer, type ComposerHandle, type ComposerSendMeta, type SendAttachment } from "@/components/community/messages/composer/composer"
import { MessageCellLayout } from "@/components/community/messages/markdown/renderers/message-cell-layout"
import { MessageAuthorLine } from "@/components/community/messages/message-author-line"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useConversationActivity } from "@/contexts/view-activity"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useMachines } from "@/hooks/community/use-machines"
import { useDmMessages } from "@/hooks/community/use-messages"
import { useDeleteMessage, useUploadFile } from "@/hooks/community/mutations"
import {
  useDeleteWorkThread,
  useSendWorkTurn,
  useStopWorkThread,
  useUpdateWorkThread,
  useWorkElapsedNow,
  useWorkLiveSnapshot,
  useWorkThreadChannelSubscription,
  useWorkThreadDeletedSync,
  useWorkThreads,
} from "@/hooks/community/use-work-threads"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { formatWorkTurnFallbackText } from "@/lib/community/messages/format-selected-messages"
import { buildTextSelectionQuote, type BlockQuotePayload } from "@/lib/community/messages/message-selection-quote"
import type { ReplyTarget } from "@/lib/community/models/message"
import { toastApiError } from "@/lib/api/client"
import { useUiHandlers } from "@/stores/community"
import { useWorkLiveTurn, useWorkLiveTurnId } from "@/stores/community/work-stream"
import { cn } from "@/lib/utils"
import { formatElapsedWorkDuration, WorkRunningBars } from "./work-running-bars"
import { WorkThreadRuntimeBar } from "./work-thread-runtime-bar"
import { WorkTurnBlocks } from "./work-turn-blocks"

const EMPTY_MEMBERS: never[] = []
const MAX_WORK_ATTACHMENTS = 10
const ignoreOpenThread = () => {}

const WorkLiveTurnRow = memo(function WorkLiveTurnRow({ channelId, thread, isMobile }: {
  channelId: string; thread: WorkThreadSummary; isMobile: boolean
}) {
  const liveTurn = useWorkLiveTurn(channelId)
  const isRunning = thread.status === "running"
  const nowMs = useWorkElapsedNow(isRunning || Boolean(liveTurn))
  const matching = liveTurn && (!thread.activeTurnId || liveTurn.turnId === thread.activeTurnId) ? liveTurn : null
  const fallbackStartedMs = Date.parse(thread.updatedAt)
  const startedAtMs = matching?.startedAtMs ?? (Number.isFinite(fallbackStartedMs) ? fallbackStartedMs : nowMs)
  if (!isRunning && !matching) return null
  return (
    <div data-testid="work-live-turn" className="py-2">
      <MessageCellLayout
        renderer="current"
        slots={{
          actions: null, reply: null, selection: null, footer: null, header: null, content: null,
          avatar: (
            <div className={cn("grid shrink-0 place-items-center self-start bg-secondary text-foreground", isMobile ? "size-8 rounded-lg" : "size-10 rounded-xl")}>
              <ProviderLogo provider={thread.runtime} className={isMobile ? "size-4" : "size-5"} />
            </div>
          ),
        }}
      >
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <MessageAuthorLine authorName={runtimeLabel(thread.runtime)} timestamp={`${thread.model ?? "default"}${thread.effort ? ` · ${thread.effort}` : ""}`} variant={isMobile ? "compact" : "message"} />
          <span className="inline-flex items-center gap-1.5 font-mono text-xs font-medium text-(--status-online)">
            <WorkRunningBars size="sm" />
            <span>Working · {formatElapsedWorkDuration(startedAtMs, nowMs)}</span>
          </span>
        </div>
        <WorkTurnBlocks messageId={`live:${matching?.turnId ?? thread.activeTurnId ?? "turn"}`} blocks={matching?.blocks ?? []} streaming={isRunning} />
      </MessageCellLayout>
    </div>
  )
})

export function WorkThreadView({ channelId, routeCommitted = true, onMobileBack, onDeleted, onColdEntryMissing }: {
  channelId: string; routeCommitted?: boolean; onMobileBack: () => void; onDeleted: () => void; onColdEntryMissing?: () => void
}) {
  const bp = useBreakpoint()
  const isMobile = bp === "mobile"
  const currentUser = useCurrentUser()
  const conversationActive = useConversationActivity()
  const uiHandlers = useUiHandlers()
  const { machines } = useMachines()
  const threadsQuery = useWorkThreads()
  const thread = useMemo(() => threadsQuery.data?.threads.find((t) => t.channelId === channelId) ?? null, [channelId, threadsQuery.data?.threads])
  const dmFeed = useDmMessages(channelId)
  const liveTurnId = useWorkLiveTurnId(channelId)
  const uploadFile = useUploadFile()
  const deleteMessage = useDeleteMessage()
  const sendTurn = useSendWorkTurn()
  const stopThread = useStopWorkThread()
  const updateThread = useUpdateWorkThread()
  const deleteThread = useDeleteWorkThread()

  useWorkLiveSnapshot(channelId, thread)
  useWorkThreadChannelSubscription(channelId, Boolean(thread) && routeCommitted && conversationActive)
  useWorkThreadDeletedSync({
    hasThread: Boolean(thread),
    hasListData: Boolean(threadsQuery.data),
    isFetching: threadsQuery.isFetching,
    isError: threadsQuery.isError,
    routeCommitted,
    onDeleted,
    onColdEntryMissing,
  })

  const composerRef = useRef<ComposerHandle | null>(null)
  const uploadedIdsRef = useRef<WeakMap<File, string>>(new WeakMap())
  const pendingNonceRef = useRef<{ fingerprint: string; clientNonce: string } | null>(null)
  const [renaming, setRenaming] = useState(false)
  const [renameDraft, setRenameDraft] = useState("")
  const [replyTo, setReplyTo] = useState<ReplyTarget | null>(null)
  const [localSubmitVersion, setLocalSubmitVersion] = useState(0)
  const activeMachine = useMemo(() => (thread?.machineId ? machines.find((m) => m.id === thread.machineId) : undefined), [machines, thread?.machineId])

  const persistedTurnIds = useMemo(() => {
    const ids = new Set<string>()
    for (const m of dmFeed.messages) {
      if (m.workTurn?.turnId) ids.add(m.workTurn.turnId)
    }
    return ids
  }, [dmFeed.messages])

  const handleQuote = useCallback((messageId: string, quotedText: string) => {
    const quote = buildTextSelectionQuote(messageId, quotedText)
    if (quote) { composerRef.current?.insertQuote(quote); composerRef.current?.focusEditor() }
  }, [])
  const handleQuoteBlock = useCallback((messageId: string, block: BlockQuotePayload) => {
    composerRef.current?.insertQuote({ ...block, messageId }); composerRef.current?.focusEditor()
  }, [])
  const resolveUserName = useCallback(
    (userId: string) => (userId === currentUser.id ? (currentUser.name || "You") : userId),
    [currentUser.id, currentUser.name],
  )
  const handleReply = useCallback((messageId: string) => {
    const msg = dmFeed.messages.find((m) => m.id === messageId)
    if (!msg) return
    const text = (msg.content ?? "").trim() || (msg.workTurn ? formatWorkTurnFallbackText(msg.workTurn) : "")
    setReplyTo({
      id: msg.id,
      ...(msg.workTurn ? {} : { authorId: msg.authorId ?? currentUser.id }),
      authorName: msg.workTurn ? runtimeLabel(msg.workTurn.runtime) : (msg.authorName || currentUser.name || "You"),
      text,
    })
    composerRef.current?.focusEditor()
  }, [currentUser.id, currentUser.name, dmFeed.messages])
  const handleCopy = useCallback((messageId: string, selectedText?: string) => {
    const msg = dmFeed.messages.find((m) => m.id === messageId)
    const content = msg
      ? (selectedText ?? ((msg.content ?? "").trim() || (msg.workTurn ? formatWorkTurnFallbackText(msg.workTurn) : "")))
      : ""
    if (content) {
      void navigator.clipboard?.writeText(content)
      toast("Copied to clipboard")
    }
  }, [dmFeed.messages])
  const handleDeleteMessage = useCallback(async (messageId: string) => { await deleteMessage.mutateAsync({ channelId, messageId }) }, [channelId, deleteMessage])
  const handleUpdateThread = useCallback((patch: { title?: string; runtime?: string; model?: string | null; effort?: string | null }) => {
    updateThread.mutate({ channelId, ...patch }, { onError: (err) => toastApiError(err, "Failed to update thread") })
  }, [channelId, updateThread])

  const handleDeferredSubmit = useCallback(async (markdown: string, attachments?: SendAttachment[], _mentionType?: "everyone", meta?: ComposerSendMeta) => {
    if (!thread) return
    const trimmed = markdown.trim()
    let attachmentIds: string[] | undefined
    if (attachments && attachments.length > 0) {
      if (attachments.length > MAX_WORK_ATTACHMENTS) {
        const message = `You can attach at most ${MAX_WORK_ATTACHMENTS} files per turn.`
        toast.error(message)
        throw new Error(message)
      }
      try {
        attachmentIds = await Promise.all(attachments.map(async (att) => {
          const cached = uploadedIdsRef.current.get(att.file)
          if (cached) return cached
          const res = await uploadFile.mutateAsync({ target: { dmId: channelId }, file: att.file, thumbnailBlob: att.thumbnailBlob, width: att.width, height: att.height })
          uploadedIdsRef.current.set(att.file, res.id)
          return res.id
        }))
      } catch (err) {
        toastApiError(err, "Failed to upload attachment")
        throw err
      }
    }
    if (!trimmed && (!attachmentIds || attachmentIds.length === 0)) return
    const effectiveReplyToId = replyTo?.id ?? meta?.inferredReplyToId
    const fingerprint = `${channelId}\0${trimmed}\0${(attachmentIds ?? []).join(",")}\0${effectiveReplyToId ?? ""}`
    const clientNonce = pendingNonceRef.current?.fingerprint === fingerprint ? pendingNonceRef.current.clientNonce : crypto.randomUUID()
    pendingNonceRef.current = { fingerprint, clientNonce }
    try {
      await sendTurn.mutateAsync({ channelId, content: trimmed, clientNonce, ...(attachmentIds?.length ? { attachments: attachmentIds } : {}), ...(effectiveReplyToId ? { replyToId: effectiveReplyToId } : {}) })
      pendingNonceRef.current = null
      setReplyTo(null)
      setLocalSubmitVersion((v) => v + 1)
      if (attachments) for (const att of attachments) uploadedIdsRef.current.delete(att.file)
    } catch (err) {
      toastApiError(err, "Failed to send prompt")
      throw err
    }
  }, [channelId, replyTo, sendTurn, thread, uploadFile])

  const commitRename = () => {
    const nextTitle = renameDraft.trim()
    setRenaming(false)
    if (thread && nextTitle && nextTitle !== thread.title) handleUpdateThread({ title: nextTitle })
  }

  if (!thread) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <MessageHeader leading={<MessageHeaderMobileBack onNavigate={onMobileBack} label="Back to threads" />} identity={<span className="text-sm text-muted-foreground">{threadsQuery.isPending ? "Loading thread…" : "Thread unavailable"}</span>} />
        {!threadsQuery.isPending && (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm text-muted-foreground">This thread could not be loaded.</p>
            <Button variant="outline" size="sm" onClick={() => { void threadsQuery.refetch() }}>Try again</Button>
          </div>
        )}
      </div>
    )
  }

  const isRunning = thread.status === "running"
  const activeTurnPersisted = Boolean(thread.activeTurnId && persistedTurnIds.has(thread.activeTurnId))
  const liveTurnPersisted = Boolean(liveTurnId && persistedTurnIds.has(liveTurnId))
  const showLiveTurn = (isRunning && !activeTurnPersisted) || Boolean(liveTurnId && !liveTurnPersisted)
  const lastMsg = dmFeed.messages.at(-1)
  const showThreadError = Boolean(
    thread.status === "failed"
    && thread.lastError
    && !showLiveTurn
    && !(lastMsg?.workTurn?.status === "failed" && lastMsg.workTurn.error === thread.lastError),
  )

  return (
    <ConversationSurface
      channelId={channelId}
      subtype="dm"
      inputActive={conversationActive && routeCommitted}
      header={
        <MessageHeader
          leading={<MessageHeaderMobileBack onNavigate={onMobileBack} label="Back to threads" />}
          identityClassName="min-w-0 flex-1 gap-2.5"
          identity={
            <>
              <div data-channel-header-icon className="grid size-7 shrink-0 place-items-center rounded-md bg-muted text-foreground">
                <ProviderLogo provider={thread.runtime} className="size-4" />
              </div>
              <div className="min-w-0 flex-1">
                {renaming ? (
                  <Input value={renameDraft} onChange={(e) => setRenameDraft(e.target.value)} onBlur={commitRename} onKeyDown={(e) => { if (e.key === "Enter") commitRename(); if (e.key === "Escape") setRenaming(false) }} maxLength={WORK_THREAD_TITLE_MAX_LENGTH} autoFocus className="h-7 border-0 bg-transparent px-0 text-sm font-semibold" />
                ) : (
                  <div className="truncate text-sm font-semibold leading-tight tracking-tight text-foreground">{thread.title || "New thread"}</div>
                )}
                <div className="mt-0.5 flex items-center gap-1.5 overflow-hidden font-mono text-xs leading-none text-muted-foreground">
                  {activeMachine && (
                    <>
                      <PresenceStatus online={isPresenceOnline(activeMachine.status)} label={activeMachine.displayName} className="text-xs" />
                      {(thread.cwd || (thread.gitBranch && !isMobile)) && <span aria-hidden="true" className="opacity-40">·</span>}
                    </>
                  )}
                  {thread.cwd && <span className="truncate">{thread.cwd}</span>}
                  {thread.gitBranch && !isMobile && (
                    <>
                      <span aria-hidden="true" className="opacity-40">·</span>
                      <span className="inline-flex shrink-0 items-center gap-1 text-foreground/80"><GitBranch className="size-3 text-primary" /><span>{thread.gitBranch}</span></span>
                    </>
                  )}
                </div>
              </div>
            </>
          }
          actions={
            <DropdownMenu>
              <Tooltip>
                <DropdownMenuTrigger
                  render={
                    <TooltipTrigger
                      render={
                        <Button variant="ghost" size="icon-sm" aria-label="Thread actions" className="size-11 sm:size-7" />
                      }
                    />
                  }
                >
                  <MoreHorizontal className="size-4 text-muted-foreground" />
                </DropdownMenuTrigger>
                <TooltipContent>Thread actions</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuItem onClick={() => { setRenameDraft(thread.title); setRenaming(true) }}><Pencil className="size-4" /><span>Rename</span></DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => deleteThread.mutate(channelId, { onSuccess: onDeleted, onError: (e) => toastApiError(e, "Failed to delete thread") })}><Trash2 className="size-4" /><span>Delete thread</span></DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          }
        />
      }
      messageListProps={{
        ...buildMessageListProps(dmFeed),
        variant: "dm",
        channel: thread.title || "Thread",
        messages: dmFeed.messages,
        loading: dmFeed.isLoading && dmFeed.messages.length === 0,
        retryingInitialLoad: dmFeed.isFetching,
        localSubmitVersion,
        onOpenThread: ignoreOpenThread,
        onReply: handleReply,
        onCopy: handleCopy,
        onQuote: handleQuote,
        onQuoteBlock: handleQuoteBlock,
        onDelete: handleDeleteMessage,
        onPreviewImage: uiHandlers.previewImage,
        onPreviewAttachment: uiHandlers.previewAttachment,
        onOpenProfile: uiHandlers.openProfile,
        resolveUserName,
        viewerUserId: currentUser.id,
        active: routeCommitted,
        positioningActive: true,
        trailingContent: showLiveTurn ? <WorkLiveTurnRow channelId={channelId} thread={thread} isMobile={isMobile} /> : undefined,
        hero: (
          <div className="flex flex-col items-start gap-2 py-4">
            <div className="grid size-12 place-items-center rounded-xl bg-secondary text-foreground"><ProviderLogo provider={thread.runtime} className="size-6" /></div>
            <p className="text-base font-semibold tracking-tight text-foreground">{thread.title || "New thread"}</p>
            <p className="max-w-md text-xs text-muted-foreground">
              {thread.cwd ? `Running ${runtimeLabel(thread.runtime)} directly in ${thread.cwd}.` : `Running ${runtimeLabel(thread.runtime)} directly on ${activeMachine?.displayName ?? "your machine"}.`}
            </p>
          </div>
        ),
      }}
      footer={
        <>
          {showThreadError && (
            <div role="alert" className="mx-(--community-composer-inline-start) mb-1.5 flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 wrap-break-word">{thread.lastError}</span>
            </div>
          )}
          <WorkThreadRuntimeBar thread={thread} machines={machines} stopping={stopThread.isPending} onUpdateThread={handleUpdateThread} onStop={() => stopThread.mutate(channelId, { onError: (e) => toastApiError(e, "Failed to stop turn") })} />
          <Composer
            ref={composerRef}
            channel={thread.title || "thread"}
            context="dm"
            members={EMPTY_MEMBERS}
            sendContract="deferred"
            hideAttach={false}
            hideEmoji={true}
            replyingTo={replyTo ?? undefined}
            onCancelReply={() => setReplyTo(null)}
            autoFocus={bp === "desktop"}
            deferEditorMount={isMobile}
            draftKey={`work-thread/${channelId}`}
            placeholder={isRunning ? "Agent is running — stop to send another prompt" : `Ask ${runtimeLabel(thread.runtime)}${thread.cwd ? ` in ${thread.cwd}` : ""}…`}
            onDeferredSubmit={handleDeferredSubmit}
          />
        </>
      }
    />
  )
}
