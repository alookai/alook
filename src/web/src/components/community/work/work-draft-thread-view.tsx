"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import {
  isPresenceOnline,
  WORK_THREAD_TITLE_MAX_LENGTH,
  type WorkAttachmentRef,
  type WorkThreadSummary,
} from "@alook/shared"
import { GitBranch } from "lucide-react"
import { Pointer } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Avatar } from "@/components/community/community-avatar"
import { ConversationSurface } from "@/components/community/channels/conversation-surface"
import { MessageHeader, MessageHeaderMobileBack } from "@/components/community/channels/message-header"
import { Composer, type ComposerHandle, type SendAttachment } from "@/components/community/messages/composer/composer"
import { MessageBody } from "@/components/community/messages/markdown/message-body"
import { MessageCellLayout } from "@/components/community/messages/markdown/renderers/message-cell-layout"
import { MessageAuthorLine } from "@/components/community/messages/message-author-line"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useConversationActivity } from "@/contexts/view-activity"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useMachines } from "@/hooks/community/use-machines"
import { useUploadFile } from "@/hooks/community/mutations"
import {
  pickDefaultWorkRuntime,
  useCreateWorkThread,
  useIsMountedRef,
  useSendWorkTurn,
  useUpdateWorkProject,
  useWorkThreads,
} from "@/hooks/community/use-work-threads"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { compactRuntimeLabel, formatWorkTurnMetadata } from "@/lib/community/bots/runtime-label"
import { formatMessageTime } from "@/lib/community/format-time"
import { clearComposerDraft, writeComposerDraft } from "@/lib/community/messages/composer-draft"
import { acceptMessageIntent } from "@/lib/community/messages/message-send-intent"
import { toastApiError } from "@/lib/api/client"
import {
  promoteOptimisticWorkLiveTurn,
  rollbackOptimisticWorkLiveTurn,
  startOptimisticWorkLiveTurn,
} from "@/stores/community/work-stream"
import {
  extractAvailableWorkRuntimeIds,
  getWorkDraftRevision,
  patchWorkDraft,
  readCachedWorkRuntimeModel,
  resetWorkDraft,
  resolveWorkDraftOptions,
  useWorkDraft,
  WORK_DRAFT_CHANNEL_ID,
  workDraftComposerKey,
} from "./work-draft-store"
import { WorkMachineLabel, WorkRunningBars } from "./work-running-bars"
import { WorkThreadRuntimeBar } from "./work-thread-runtime-bar"

const EMPTY_COMPOSER_MEMBERS: never[] = []
const MAX_WORK_ATTACHMENTS = 10
const ignoreStop = () => {}

type PendingDraftSend = {
  revision: number
  content: string
  attachmentNames: readonly string[]
  createdAt: string
  runtime: string
  model: string | null
  effort: string | null
}

function buildPlainTextComposerDoc(markdown: string) {
  const paragraphs = markdown.split(/\r?\n/).map((line) => (
    line ? { type: "paragraph", content: [{ type: "text", text: line }] } : { type: "paragraph" }
  ))
  return {
    type: "doc",
    content: paragraphs.length > 0 ? paragraphs : [{ type: "paragraph" }],
  }
}

function extractLeafFolder(cwd: string | null | undefined): string | null {
  if (!cwd) return null
  const trimmed = cwd.replace(/\/+$/, "")
  if (!trimmed) return cwd
  const parts = trimmed.split("/").filter(Boolean)
  return parts.at(-1) ?? trimmed
}

export function WorkDraftThreadView({
  routeCommitted = true,
  onMobileBack,
  onCreatedThread,
}: {
  routeCommitted?: boolean
  onMobileBack: () => void
  onCreatedThread: (channelId: string) => void
}) {
  const bp = useBreakpoint()
  const isMobile = bp === "mobile"
  const currentUser = useCurrentUser()
  const registry = useOptionalCommunityDbRegistry()
  const conversationActive = useConversationActivity()
  const { machines } = useMachines()
  const threadsQuery = useWorkThreads()
  const draft = useWorkDraft()
  const createThread = useCreateWorkThread()
  const updateProject = useUpdateWorkProject()
  const sendTurn = useSendWorkTurn(currentUser.id)
  const uploadFile = useUploadFile()

  const composerRef = useRef<ComposerHandle | null>(null)
  const mountedRef = useIsMountedRef()
  const submittingRef = useRef(false)
  const createdChannelRef = useRef<{ revision: number; channelId: string } | null>(null)
  const uploadedIdsRef = useRef<{ channelId: string; map: WeakMap<File, string> }>({
    channelId: WORK_DRAFT_CHANNEL_ID,
    map: new WeakMap(),
  })
  const pendingNonceRef = useRef<{ channelId: string; fingerprint: string; clientNonce: string } | null>(null)
  const [pendingSend, setPendingSend] = useState<PendingDraftSend | null>(null)
  const [runtimePickerOpen, setRuntimePickerOpen] = useState(false)

  const defaultMachine = useMemo(
    () => machines.find((m) => isPresenceOnline(m.status)) ?? machines[0],
    [machines],
  )
  const project = useMemo(
    () => (draft.projectId ? threadsQuery.data?.projects.find((p) => p.id === draft.projectId) ?? null : null),
    [draft.projectId, threadsQuery.data?.projects],
  )
  const resolvedMachine = useMemo(() => {
    const candidateId = project?.machineId ?? draft.machineId
    if (candidateId) {
      const found = machines.find((m) => m.id === candidateId)
      if (found) return found
    }
    return defaultMachine
  }, [defaultMachine, draft.machineId, machines, project?.machineId])

  const machineOnline = resolvedMachine ? isPresenceOnline(resolvedMachine.status) : true
  const resolvedProjectId = project?.id ?? (threadsQuery.data ? null : draft.projectId)
  const resolvedCwd = project?.cwd ?? (draft.projectId ? null : draft.cwd)
  const resolvedGitBranch = project?.gitBranch ?? (draft.projectId ? null : draft.gitBranch)
  const availableRuntimes = useMemo(
    () => extractAvailableWorkRuntimeIds(resolvedMachine),
    [resolvedMachine],
  )
  const {
    runtime: resolvedRuntime,
    model: resolvedModel,
    effort: resolvedEffort,
  } = resolveWorkDraftOptions({
    projectId: resolvedProjectId,
    draftRuntime: draft.runtime,
    draftModel: draft.model,
    draftEffort: draft.effort,
    defaultRuntime: project?.defaultRuntime,
    defaultModel: project?.defaultModel,
    defaultEffort: project?.defaultEffort,
    fallbackRuntime: pickDefaultWorkRuntime(resolvedMachine),
    availableRuntimes,
  })

  const draftThread = useMemo<WorkThreadSummary>(
    () => ({
      channelId: WORK_DRAFT_CHANNEL_ID,
      projectId: project?.id ?? null,
      machineId: resolvedMachine?.id ?? null,
      cwd: resolvedCwd,
      gitBranch: resolvedGitBranch,
      title: "",
      runtime: resolvedRuntime,
      model: resolvedModel,
      effort: resolvedEffort,
      status: "idle",
      activeTurnId: null,
      externalSessionId: null,
      lastError: null,
      pinnedAt: null,
      archivedAt: null,
      lastMessageAt: null,
      createdAt: "",
      updatedAt: "",
    }),
    [
      project?.id,
      resolvedCwd,
      resolvedEffort,
      resolvedGitBranch,
      resolvedMachine?.id,
      resolvedModel,
      resolvedRuntime,
    ],
  )

  const draftScopeKey = workDraftComposerKey(resolvedProjectId)
  const composerDraftStorageScope = registry ? `${registry.accountId}:${draftScopeKey}` : draftScopeKey
  const compactRuntime = compactRuntimeLabel(resolvedRuntime)
  const mobileLocationLabel =
    project?.name ?? extractLeafFolder(resolvedCwd) ?? resolvedMachine?.displayName ?? "Ideas"

  const handleUpdateDraft = useCallback(
    (patch: { runtime?: string; model?: string | null; effort?: string | null }) => {
      const normalizedPatch =
        patch.runtime === undefined && draft.runtime === null && resolvedRuntime
          ? {
              runtime: resolvedRuntime,
              model: resolvedModel,
              effort: resolvedEffort,
              ...patch,
            }
          : patch
      patchWorkDraft(normalizedPatch, resolvedProjectId)
      if (resolvedProjectId) {
        const nextRuntime = normalizedPatch.runtime !== undefined ? normalizedPatch.runtime : resolvedRuntime
        const nextModel = normalizedPatch.model !== undefined
          ? normalizedPatch.model
          : normalizedPatch.runtime !== undefined && normalizedPatch.runtime !== resolvedRuntime
            ? (readCachedWorkRuntimeModel(normalizedPatch.runtime)?.model ?? null)
            : resolvedModel
        const nextEffort = normalizedPatch.effort !== undefined
          ? normalizedPatch.effort
          : normalizedPatch.runtime !== undefined && normalizedPatch.runtime !== resolvedRuntime
            ? (readCachedWorkRuntimeModel(normalizedPatch.runtime)?.effort ?? null)
            : resolvedEffort
        updateProject.mutate({
          projectId: resolvedProjectId,
          defaultRuntime: nextRuntime,
          defaultModel: nextModel,
          defaultEffort: nextEffort,
        })
      }
    },
    [draft.runtime, resolvedEffort, resolvedModel, resolvedProjectId, resolvedRuntime, updateProject],
  )

  const activePendingSend = pendingSend && pendingSend.revision === draft.revision ? pendingSend : null

  const restoreFailedDraft = useCallback(
    (markdown: string, attachments?: SendAttachment[]) => {
      if (!mountedRef.current || (!markdown && !attachments?.length)) return
      const handle = composerRef.current
      if (!handle || !handle.isEmpty()) return
      handle.restoreDraft(markdown, attachments)
    },
    [mountedRef],
  )

  const handleAcceptSend = useCallback(
    (markdown: string, attachments?: SendAttachment[]): boolean => {
      const trimmed = markdown.trim()
      if (!trimmed && (!attachments || attachments.length === 0)) return false
      if (submittingRef.current) return false
      if (!resolvedMachine) {
        toast.error("Connect a machine before starting a thread.")
        return false
      }
      if (attachments && attachments.length > MAX_WORK_ATTACHMENTS) {
        toast.error(`You can attach at most ${MAX_WORK_ATTACHMENTS} files per turn.`)
        return false
      }

      const submitRevision = draft.revision
      const submitRuntime = resolvedRuntime
      const submitModel = resolvedModel
      const submitEffort = resolvedEffort
      const submitCwd = resolvedCwd
      const submitProjectId = project?.id ?? null
      const submitMachineId = resolvedMachine.id
      const attachmentNames = (attachments ?? []).map((att) => att.file.name || "attachment")

      submittingRef.current = true
      setPendingSend({
        revision: submitRevision,
        content: trimmed,
        attachmentNames,
        createdAt: new Date().toISOString(),
        runtime: submitRuntime,
        model: submitModel,
        effort: submitEffort,
      })

      void (async () => {
        let targetChannelId: string | null = null
        let clientNonce: string | null = null
        let optimisticTurnId: string | null = null
        let handedAttachmentsToStream = false
        let restoredToComposer = false
        let navigated = false

        const rollbackChannelOptimisticState = () => {
          if (!targetChannelId) return
          if (optimisticTurnId) {
            rollbackOptimisticWorkLiveTurn(targetChannelId, optimisticTurnId)
          }
          if (clientNonce && registry?.runtime) {
            registry.runtime.messageStream.actions.dispatch(
              { kind: "dm", id: targetChannelId },
              { type: "terminalReject", nonce: clientNonce },
            )
          }
        }

        const persistFailedPromptToTargetThread = () => {
          if (!targetChannelId || !trimmed) return
          const threadDraftKey = `work-thread/${targetChannelId}`
          const scopedKey = registry ? `${registry.accountId}:${threadDraftKey}` : threadDraftKey
          writeComposerDraft(scopedKey, buildPlainTextComposerDoc(markdown))
        }

        try {
          targetChannelId =
            createdChannelRef.current?.revision === submitRevision
              ? createdChannelRef.current.channelId
              : null

          if (!targetChannelId) {
            const autoTitle = trimmed
              ? trimmed.split(/\r?\n/, 1)[0]?.slice(0, WORK_THREAD_TITLE_MAX_LENGTH)
              : undefined
            const { thread } = await createThread.mutateAsync({
              projectId: submitProjectId,
              machineId: submitMachineId,
              cwd: submitCwd,
              ...(autoTitle ? { title: autoTitle } : {}),
              runtime: submitRuntime,
              model: submitModel,
              effort: submitEffort,
            })
            targetChannelId = thread.channelId
            createdChannelRef.current = {
              revision: submitRevision,
              channelId: targetChannelId,
            }
          }

          if (!mountedRef.current || getWorkDraftRevision() !== submitRevision) {
            return
          }

          const attachmentFingerprint = (attachments ?? [])
            .map((att) => `${att.file.name}:${att.file.size}:${att.file.lastModified}`)
            .join(",")
          const fingerprint = `${targetChannelId}\0${trimmed}\0${attachmentFingerprint}`
          clientNonce =
            pendingNonceRef.current?.channelId === targetChannelId
            && pendingNonceRef.current.fingerprint === fingerprint
              ? pendingNonceRef.current.clientNonce
              : crypto.randomUUID()
          pendingNonceRef.current = { channelId: targetChannelId, fingerprint, clientNonce }
          optimisticTurnId = `opt-${clientNonce}`

          if (registry?.runtime && (trimmed || attachments?.length)) {
            acceptMessageIntent(
              registry.runtime,
              { kind: "dm", id: targetChannelId },
              {
                content: trimmed,
                author: {
                  id: currentUser.id,
                  name: currentUser.name,
                  avatar: currentUser.avatar ?? "",
                },
                nonce: clientNonce,
                attachments,
              },
            )
            handedAttachmentsToStream = Boolean(attachments?.length)
          }
          startOptimisticWorkLiveTurn(targetChannelId, optimisticTurnId, {
            sessionPhase: "reading",
            optimisticPending: true,
          })

          clearComposerDraft(composerDraftStorageScope)
          if (composerDraftStorageScope !== draftScopeKey) {
            clearComposerDraft(draftScopeKey)
          }

          if (mountedRef.current && getWorkDraftRevision() === submitRevision) {
            navigated = true
            onCreatedThread(targetChannelId)
          }

          let attachmentIds: string[] | undefined
          let attachmentRefs: WorkAttachmentRef[] | undefined
          if (attachments && attachments.length > 0) {
            try {
              if (uploadedIdsRef.current.channelId !== targetChannelId) {
                uploadedIdsRef.current = { channelId: targetChannelId, map: new WeakMap() }
              }
              const uploadCache = uploadedIdsRef.current.map
              const uploaded = await Promise.all(
                attachments.map(async (att) => {
                  const cached = uploadCache.get(att.file)
                  const id =
                    cached
                    ?? (
                      await uploadFile.mutateAsync({
                        target: { dmId: targetChannelId! },
                        file: att.file,
                        thumbnailBlob: att.thumbnailBlob,
                        width: att.width,
                        height: att.height,
                      })
                    ).id
                  if (!cached) uploadCache.set(att.file, id)
                  return {
                    id,
                    filename: att.file.name || "attachment",
                    contentType: att.file.type || "application/octet-stream",
                    size: att.file.size,
                  } satisfies WorkAttachmentRef
                }),
              )
              attachmentIds = uploaded.map((u) => u.id)
              attachmentRefs = uploaded
            } catch (err) {
              rollbackChannelOptimisticState()
              if (mountedRef.current) {
                setPendingSend(null)
                restoreFailedDraft(markdown, attachments)
                restoredToComposer = true
              } else if (navigated) {
                persistFailedPromptToTargetThread()
              }
              toastApiError(err, "Failed to upload attachment")
              return
            }
          }

          try {
            const res = await sendTurn.mutateAsync({
              channelId: targetChannelId,
              content: trimmed,
              clientNonce,
              runtime: submitRuntime,
              model: submitModel,
              effort: submitEffort,
              ...(attachmentIds?.length ? { attachments: attachmentIds } : {}),
              ...(attachmentRefs?.length ? { attachmentRefs } : {}),
            })
            if (optimisticTurnId) {
              if (res?.localDispatched) {
                rollbackOptimisticWorkLiveTurn(targetChannelId, optimisticTurnId)
              } else if (res?.turnId) {
                promoteOptimisticWorkLiveTurn(targetChannelId, optimisticTurnId, res.turnId, "running")
              } else {
                rollbackOptimisticWorkLiveTurn(targetChannelId, optimisticTurnId)
              }
            }
            pendingNonceRef.current = null
            createdChannelRef.current = null
            if (getWorkDraftRevision() === submitRevision) {
              resetWorkDraft()
            }
            if (attachments && uploadedIdsRef.current.channelId === targetChannelId) {
              for (const att of attachments) uploadedIdsRef.current.map.delete(att.file)
            }
          } catch (err) {
            rollbackChannelOptimisticState()
            if (mountedRef.current) {
              setPendingSend(null)
              restoreFailedDraft(markdown, attachments)
              restoredToComposer = true
            } else if (navigated) {
              persistFailedPromptToTargetThread()
            }
            toastApiError(err, "Failed to send prompt")
          }
        } catch (err) {
          rollbackChannelOptimisticState()
          if (mountedRef.current) {
            setPendingSend(null)
            restoreFailedDraft(markdown, attachments)
            restoredToComposer = true
          }
          toastApiError(err, "Failed to start thread")
        } finally {
          if (attachments?.length && !handedAttachmentsToStream && !restoredToComposer) {
            for (const att of attachments) {
              if (att.previewObjectUrl) URL.revokeObjectURL(att.previewObjectUrl)
            }
          }
          submittingRef.current = false
          if (mountedRef.current) {
            setPendingSend((prev) => (prev?.revision === submitRevision ? null : prev))
          }
        }
      })()

      return true
    },
    [
      composerDraftStorageScope,
      createThread,
      currentUser.avatar,
      currentUser.id,
      currentUser.name,
      draft.revision,
      draftScopeKey,
      mountedRef,
      onCreatedThread,
      project?.id,
      registry,
      resolvedCwd,
      resolvedEffort,
      resolvedMachine,
      resolvedModel,
      resolvedRuntime,
      restoreFailedDraft,
      sendTurn,
      uploadFile,
    ],
  )

  return (
    <ConversationSurface
      channelId={WORK_DRAFT_CHANNEL_ID}
      subtype="dm"
      inputActive={conversationActive && routeCommitted}
      header={
        <MessageHeader
          leading={<MessageHeaderMobileBack onNavigate={onMobileBack} label="Back to threads" />}
          identityClassName="min-w-0 flex-1 gap-2.5"
          identity={
            <>
              <button
                type="button"
                data-channel-header-icon
                aria-label={`Choose agent (${compactRuntime})`}
                title="Switch agent or model"
                onClick={() => setRuntimePickerOpen(true)}
                className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-md bg-muted text-foreground transition-transform active:translate-y-0.5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                {resolvedRuntime ? (
                  <ProviderLogo provider={resolvedRuntime} className="size-4" />
                ) : (
                  <Pointer className="size-4" aria-hidden="true" />
                )}
              </button>
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    data-testid="work-draft-header-title"
                    className="min-w-0 truncate text-sm font-semibold leading-tight tracking-tight text-foreground"
                  >
                    New thread
                  </span>
                </div>
                <div
                  data-testid="work-header-subtitle-mobile"
                  className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden font-mono text-xs leading-snug text-muted-foreground sm:hidden"
                >
                  {resolvedMachine && (
                    <WorkMachineLabel online={machineOnline} label={resolvedMachine.displayName} dotOnly className="shrink-0" />
                  )}
                  <span className="min-w-0 truncate">{mobileLocationLabel}</span>
                </div>
                <div
                  data-testid="work-header-subtitle-desktop"
                  className="mt-0.5 hidden min-w-0 items-center gap-1.5 overflow-hidden font-mono text-xs leading-snug text-muted-foreground sm:flex"
                >
                  {resolvedMachine && (
                    <>
                      <WorkMachineLabel online={machineOnline} label={resolvedMachine.displayName} className="max-w-44 shrink" />
                      <span aria-hidden="true" className="opacity-40">·</span>
                    </>
                  )}
                  {resolvedCwd ? (
                    <span className="min-w-0 truncate">{resolvedCwd}</span>
                  ) : (
                    <span>Ideas</span>
                  )}
                  {resolvedGitBranch && (
                    <>
                      <span aria-hidden="true" className="opacity-40">·</span>
                      <span className="inline-flex shrink-0 items-center gap-1 text-foreground/80">
                        <GitBranch className="size-3 text-primary" />
                        <span>{resolvedGitBranch}</span>
                      </span>
                    </>
                  )}
                </div>
              </div>
            </>
          }
        />
      }
      bodyOverride={
        <ScrollArea
          data-slot="work-draft-canvas"
          data-testid="work-draft-canvas"
          className="min-h-0 flex-1"
          viewportClassName="h-full overflow-x-clip overflow-y-auto overscroll-contain [overflow-anchor:none]"
          contentClassName="flex min-h-full flex-col pl-(--community-composer-inline-start) pr-(--community-composer-inline-end)"
        >
          {activePendingSend ? (() => {
            const workMeta = formatWorkTurnMetadata(activePendingSend.model, activePendingSend.effort)
            return (
              <div data-testid="work-draft-optimistic-stream" className="flex flex-col pb-6">
                <div data-testid="work-draft-optimistic-user-message" className="flow-root pt-4 pb-0">
                  <div className="relative -mx-2 -my-1 flex gap-2 rounded-md px-2 py-1">
                    <MessageCellLayout
                      renderer="current"
                      slots={{
                        actions: null,
                        reply: null,
                        selection: null,
                        footer: null,
                        header: null,
                        content: null,
                        avatar: (
                          <div className="shrink-0 self-start">
                            <Avatar
                              label={currentUser.avatar ?? currentUser.name ?? "Y"}
                              seed={currentUser.id}
                              size={40}
                            />
                          </div>
                        ),
                      }}
                    >
                      <div className="relative flex min-w-0 items-baseline gap-2">
                        <MessageAuthorLine
                          authorName={currentUser.name || "You"}
                          color="var(--foreground)"
                          variant="message"
                          timestamp={formatMessageTime(activePendingSend.createdAt)}
                          timestampProps={{ dateTime: activePendingSend.createdAt }}
                        />
                      </div>
                      <div className="min-w-0">
                        {activePendingSend.content && (
                          <MessageBody
                            text={activePendingSend.content}
                            authorId={currentUser.id}
                            perspective="sender"
                          />
                        )}
                        {activePendingSend.attachmentNames.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {activePendingSend.attachmentNames.map((name, idx) => (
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
                    </MessageCellLayout>
                  </div>
                </div>
                <div data-testid="work-draft-optimistic-live-turn" className="alook-work-turn-enter flow-root pt-4 pb-0">
                  <div className="relative -mx-2 -my-1 flex gap-2 rounded-md px-2 py-1">
                    <MessageCellLayout
                      renderer="current"
                      slots={{
                        actions: null,
                        reply: null,
                        selection: null,
                        footer: null,
                        header: null,
                        content: null,
                        avatar: (
                          <div
                            data-slot="work-live-avatar"
                            data-loading="true"
                            className="alook-work-avatar-loading relative grid size-10 shrink-0 place-items-center self-start rounded-xl bg-secondary text-foreground"
                          >
                            <span
                              aria-hidden="true"
                              data-slot="work-avatar-loading-ring"
                              className="alook-work-avatar-ring pointer-events-none absolute inset-0"
                            />
                            <span
                              aria-hidden="true"
                              data-slot="work-avatar-loading-halo"
                              className="alook-work-avatar-halo pointer-events-none absolute -inset-px"
                            />
                            <span className="alook-work-avatar-icon relative z-10 grid place-items-center">
                              <ProviderLogo provider={activePendingSend.runtime} className="size-5" />
                            </span>
                          </div>
                        ),
                      }}
                    >
                      <div data-slot="work-turn-header" className="relative flex h-6 min-w-0 items-center gap-2">
                        <MessageAuthorLine
                          authorName={compactRuntimeLabel(activePendingSend.runtime)}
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
                          <span className="inline-flex items-center gap-1 leading-none">
                            <span data-slot="work-live-status-label" className="leading-none">Reading</span>
                          </span>
                        </span>
                      </div>
                    </MessageCellLayout>
                  </div>
                </div>
              </div>
            )
          })() : (
            <div
              data-slot="work-draft-hero"
              data-testid="work-draft-hero"
              className="alook-fade-in mt-auto flex flex-col items-start gap-2 pt-4 pb-6"
            >
              <button
                type="button"
                data-slot="work-empty-icon"
                data-testid="work-draft-empty-icon"
                aria-label={`Choose agent (${compactRuntime})`}
                title="Switch agent or model"
                onClick={() => setRuntimePickerOpen(true)}
                className="grid size-12 shrink-0 cursor-pointer place-items-center rounded-xl bg-secondary text-foreground transition-transform active:translate-y-0.5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                {resolvedRuntime ? (
                  <ProviderLogo provider={resolvedRuntime} className="size-6" />
                ) : (
                  <Pointer className="size-6" aria-hidden="true" />
                )}
              </button>
              <h1 className="text-base font-semibold tracking-tight text-foreground">
                New thread
              </h1>
              <p className="max-w-md text-xs text-muted-foreground">
                {resolvedCwd
                  ? `Running ${compactRuntime} directly in ${resolvedCwd}.`
                  : resolvedMachine
                    ? `Running ${compactRuntime} directly on ${resolvedMachine.displayName}.`
                    : "Connect a machine in Home → Machines to run sessions."}
              </p>
            </div>
          )}
        </ScrollArea>
      }
      footer={
        <>
          <WorkThreadRuntimeBar
            thread={draftThread}
            machines={machines}
            canChangeAgent={!activePendingSend}
            open={runtimePickerOpen}
            onOpenChange={setRuntimePickerOpen}
            stopping={false}
            onUpdateThread={handleUpdateDraft}
            onStop={ignoreStop}
          />
          <Composer
            key={draftScopeKey}
            ref={composerRef}
            channel={WORK_DRAFT_CHANNEL_ID}
            context="dm"
            members={EMPTY_COMPOSER_MEMBERS}
            sendContract="accepted"
            hideAttach={false}
            hideEmoji={true}
            autoFocus={bp === "desktop"}
            deferEditorMount={isMobile}
            draftKey={draftScopeKey}
            placeholder={
              resolvedMachine
                ? `Ask ${compactRuntime}…`
                : "Connect a machine to start…"
            }
            onAcceptSend={handleAcceptSend}
          />
        </>
      }
    />
  )
}
