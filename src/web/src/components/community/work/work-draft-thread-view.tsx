"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import {
  deriveWorkThreadAutoTitle,
  isPresenceOnline,
  type WorkAttachmentRef,
  type WorkThreadSummary,
} from "@alook/shared"
import { GitBranch } from "lucide-react"
import { Pointer } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { ConversationSurface } from "@/components/community/channels/conversation-surface"
import { MessageHeader, MessageHeaderMobileBack } from "@/components/community/channels/message-header"
import { Composer, type ComposerHandle, type SendAttachment } from "@/components/community/messages/composer/composer"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useConversationActivity } from "@/contexts/view-activity"
import { useAutoReloadBlocker } from "@/hooks/use-auto-reload-blocker"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useBots } from "@/hooks/community/use-bots"
import { useMachines } from "@/hooks/community/use-machines"
import { useCrossServerChannelRefCandidates } from "@/hooks/community/use-channel-ref-directory"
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
import { compactRuntimeLabel } from "@/lib/community/bots/runtime-label"
import { buildPlainTextComposerDoc, clearComposerDraft, writeComposerDraft } from "@/lib/community/messages/composer-draft"
import { acceptMessageIntent } from "@/lib/community/messages/message-send-intent"
import { toastApiError } from "@/lib/api/client"
import { enqueueWorkThreadPromptRestore } from "@/stores/community/work-prompt-restore"
import { startOptimisticWorkLiveTurn } from "@/stores/community/work-stream"
import {
  clearUploadedWorkAttachmentCache,
  rollbackWorkChannelOptimisticSend,
  settleWorkOptimisticLiveTurn,
  stripPreviewObjectUrls,
  uploadWorkAttachments,
} from "./use-work-thread-send"
import {
  extractAvailableWorkRuntimeIds,
  getWorkDraftRevision,
  patchWorkDraft,
  pickRecentWorkThreadOptions,
  readCachedWorkRuntimeModel,
  resetWorkDraft,
  resolveWorkDraftOptions,
  useWorkDraft,
  WORK_DRAFT_CHANNEL_ID,
  workDraftComposerKey,
} from "./work-draft-store"
import { WorkMachineLabel } from "./work-running-bars"
import { extractLeafFolder } from "./work-thread-chrome"
import { WorkThreadRuntimeBar } from "./work-thread-runtime-bar"
import { WorkDraftOptimisticStream } from "./work-thread-hero"

const EMPTY_COMPOSER_MEMBERS: never[] = []
const MAX_WORK_ATTACHMENTS = 10

type PendingDraftSend = {
  revision: number
  content: string
  attachmentNames: readonly string[]
  createdAt: string
  runtime: string
  model: string | null
  effort: string | null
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
  const { channelRefCandidates, channelRefCandidateSource, onChannelRefIntent } = useCrossServerChannelRefCandidates()
  const isMobile = bp === "mobile"
  const currentUser = useCurrentUser()
  const registry = useOptionalCommunityDbRegistry()
  const conversationActive = useConversationActivity()
  const { machines } = useMachines()
  const { bots } = useBots()
  const threadsQuery = useWorkThreads()
  const draft = useWorkDraft()
  const createThread = useCreateWorkThread()
  const updateProject = useUpdateWorkProject()
  const sendTurn = useSendWorkTurn(currentUser.id)
  const uploadFile = useUploadFile()

  const composerRef = useRef<ComposerHandle | null>(null)
  const mountedRef = useIsMountedRef()
  const submittingRevisionRef = useRef<number | null>(null)
  const uploadedIdsRef = useRef<{ channelId: string; map: WeakMap<File, string> }>({
    channelId: WORK_DRAFT_CHANNEL_ID,
    map: new WeakMap(),
  })
  const [pendingSend, setPendingSend] = useState<PendingDraftSend | null>(null)
  const [runtimePickerOpen, setRuntimePickerOpen] = useState(false)
  useAutoReloadBlocker(() => submittingRevisionRef.current !== null || pendingSend !== null)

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
  const recentThreadFallback = useMemo(
    () => pickRecentWorkThreadOptions(threadsQuery.data?.threads, resolvedProjectId, availableRuntimes),
    [availableRuntimes, resolvedProjectId, threadsQuery.data?.threads],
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
    recentFallback: recentThreadFallback,
    fallbackRuntime: pickDefaultWorkRuntime(resolvedMachine, bots),
    availableRuntimes,
  })

  const activePendingSend = pendingSend && pendingSend.revision === draft.revision ? pendingSend : null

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
      status: activePendingSend ? "running" : "idle",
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
      activePendingSend,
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
      if (submittingRevisionRef.current === draft.revision) return false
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

      submittingRevisionRef.current = submitRevision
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
        let navigated = false
        let stage: "start" | "upload" | "send" = "start"

        try {
          const autoTitle = deriveWorkThreadAutoTitle(trimmed)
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

          if (!mountedRef.current || getWorkDraftRevision() !== submitRevision) {
            return
          }

          clientNonce = crypto.randomUUID()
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

          navigated = true
          onCreatedThread(targetChannelId)
          resetWorkDraft()

          let attachmentIds: string[] | undefined
          let attachmentRefs: WorkAttachmentRef[] | undefined
          if (attachments && attachments.length > 0) {
            stage = "upload"
            const uploaded = await uploadWorkAttachments(targetChannelId, attachments, uploadedIdsRef, uploadFile)
            attachmentIds = uploaded.attachmentIds
            attachmentRefs = uploaded.attachmentRefs
          }

          stage = "send"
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
          settleWorkOptimisticLiveTurn(targetChannelId, optimisticTurnId, res)
          clearUploadedWorkAttachmentCache(targetChannelId, attachments, uploadedIdsRef)
        } catch (err) {
          if (targetChannelId) {
            rollbackWorkChannelOptimisticSend(registry, targetChannelId, clientNonce, optimisticTurnId)
          }
          const cleanAttachments = stripPreviewObjectUrls(attachments)
          if (navigated && targetChannelId) {
            const delivered = enqueueWorkThreadPromptRestore(targetChannelId, {
              text: markdown,
              attachments: cleanAttachments,
            })
            if (!delivered && trimmed) {
              const threadDraftKey = `work-thread/${targetChannelId}`
              const scopedKey = registry ? `${registry.accountId}:${threadDraftKey}` : threadDraftKey
              writeComposerDraft(scopedKey, buildPlainTextComposerDoc(markdown))
            }
          } else if (mountedRef.current && getWorkDraftRevision() === submitRevision) {
            setPendingSend(null)
            restoreFailedDraft(markdown, cleanAttachments)
          }
          toastApiError(
            err,
            stage === "upload"
              ? "Failed to upload attachment"
              : stage === "send"
                ? "Failed to send prompt"
                : "Failed to start thread",
          )
        } finally {
          if (attachments?.length && !handedAttachmentsToStream) {
            for (const att of attachments) {
              if (att.previewObjectUrl) URL.revokeObjectURL(att.previewObjectUrl)
            }
          }
          if (submittingRevisionRef.current === submitRevision) {
            submittingRevisionRef.current = null
          }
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

  const optimisticTitle = activePendingSend
    ? (deriveWorkThreadAutoTitle(activePendingSend.content) ?? "New thread")
    : "New thread"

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
                <div className="flex h-5 min-w-0 items-center gap-1.5">
                  <span
                    data-testid="work-draft-header-title"
                    className="min-w-0 truncate text-sm font-semibold leading-5 tracking-tight text-foreground"
                  >
                    {optimisticTitle}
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
          {activePendingSend ? (
            <WorkDraftOptimisticStream
              author={currentUser}
              content={activePendingSend.content}
              attachmentNames={activePendingSend.attachmentNames}
              createdAt={activePendingSend.createdAt}
              runtime={activePendingSend.runtime}
              model={activePendingSend.model}
              effort={activePendingSend.effort}
              heroTitle={optimisticTitle}
              heroDescription={
                resolvedCwd
                  ? `Running ${compactRuntimeLabel(activePendingSend.runtime)} directly in ${resolvedCwd}.`
                  : `Running ${compactRuntimeLabel(activePendingSend.runtime)} directly on ${resolvedMachine?.displayName ?? "your machine"}.`
              }
            />
          ) : (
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
            onUpdateThread={handleUpdateDraft}
          />
          <Composer
            key={draftScopeKey}
            ref={composerRef}
            channel={WORK_DRAFT_CHANNEL_ID}
            context="dm"
            members={EMPTY_COMPOSER_MEMBERS}
            channelRefCandidates={channelRefCandidates}
            channelRefCandidateSource={channelRefCandidateSource}
            onChannelRefIntent={onChannelRefIntent}
            sendContract="accepted"
            hideAttach={false}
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
