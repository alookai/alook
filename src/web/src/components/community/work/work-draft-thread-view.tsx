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
import { ConversationSurface } from "@/components/community/channels/conversation-surface"
import { MessageHeader, MessageHeaderMobileBack } from "@/components/community/channels/message-header"
import { Composer, type ComposerHandle, type SendAttachment } from "@/components/community/messages/composer/composer"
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
import { compactRuntimeLabel } from "@/lib/community/bots/runtime-label"
import { clearComposerDraft } from "@/lib/community/messages/composer-draft"
import { acceptMessageIntent } from "@/lib/community/messages/message-send-intent"
import { toastApiError } from "@/lib/api/client"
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
import { WorkMachineLabel } from "./work-running-bars"
import { WorkThreadRuntimeBar } from "./work-thread-runtime-bar"

const EMPTY_COMPOSER_MEMBERS: never[] = []
const MAX_WORK_ATTACHMENTS = 10
const ignoreStop = () => {}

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
  const [creating, setCreating] = useState(false)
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

  const handleDeferredSubmit = useCallback(
    async (markdown: string, attachments?: SendAttachment[]) => {
      const trimmed = markdown.trim()
      if (!trimmed && (!attachments || attachments.length === 0)) return
      if (submittingRef.current) {
        throw new Error("Already submitting")
      }
      if (!resolvedMachine) {
        const message = "Connect a machine before starting a thread."
        toast.error(message)
        throw new Error(message)
      }
      if (attachments && attachments.length > MAX_WORK_ATTACHMENTS) {
        const message = `You can attach at most ${MAX_WORK_ATTACHMENTS} files per turn.`
        toast.error(message)
        throw new Error(message)
      }

      const submitRevision = draft.revision
      submittingRef.current = true
      setCreating(true)
      try {
        let targetChannelId =
          createdChannelRef.current?.revision === submitRevision
            ? createdChannelRef.current.channelId
            : null

        if (!targetChannelId) {
          const autoTitle = trimmed
            ? trimmed.split(/\r?\n/, 1)[0]?.slice(0, WORK_THREAD_TITLE_MAX_LENGTH)
            : undefined
          const { thread } = await createThread.mutateAsync({
            projectId: project?.id ?? null,
            machineId: resolvedMachine.id,
            cwd: resolvedCwd,
            ...(autoTitle ? { title: autoTitle } : {}),
            runtime: resolvedRuntime,
            model: resolvedModel,
            effort: resolvedEffort,
          })
          targetChannelId = thread.channelId
          createdChannelRef.current = {
            revision: submitRevision,
            channelId: targetChannelId,
          }
        }

        let attachmentIds: string[] | undefined
        let attachmentRefs: WorkAttachmentRef[] | undefined
        if (attachments && attachments.length > 0) {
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
                    target: { dmId: targetChannelId },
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
        }

        const fingerprint = `${targetChannelId}\0${trimmed}\0${(attachmentIds ?? []).join(",")}`
        const clientNonce =
          pendingNonceRef.current?.channelId === targetChannelId
          && pendingNonceRef.current.fingerprint === fingerprint
            ? pendingNonceRef.current.clientNonce
            : crypto.randomUUID()
        pendingNonceRef.current = { channelId: targetChannelId, fingerprint, clientNonce }

        await sendTurn.mutateAsync({
          channelId: targetChannelId,
          content: trimmed,
          clientNonce,
          runtime: resolvedRuntime,
          model: resolvedModel,
          effort: resolvedEffort,
          ...(attachmentIds?.length ? { attachments: attachmentIds } : {}),
          ...(attachmentRefs?.length ? { attachmentRefs } : {}),
        })

        if (registry?.runtime && (trimmed || attachments?.length)) {
          acceptMessageIntent(
            registry.runtime,
            { kind: "dm", id: targetChannelId },
            {
              content: trimmed,
              author: {
                id: currentUser.id,
                name: currentUser.name,
                avatar: currentUser.avatar ?? null,
              },
              nonce: clientNonce,
              attachments,
            },
          )
        }

        pendingNonceRef.current = null
        createdChannelRef.current = null
        if (attachments && uploadedIdsRef.current.channelId === targetChannelId) {
          for (const att of attachments) uploadedIdsRef.current.map.delete(att.file)
        }
        clearComposerDraft(composerDraftStorageScope)
        if (composerDraftStorageScope !== draftScopeKey) {
          clearComposerDraft(draftScopeKey)
        }
        if (mountedRef.current && getWorkDraftRevision() === submitRevision) {
          onCreatedThread(targetChannelId)
          resetWorkDraft()
        }
      } catch (err) {
        toastApiError(err, "Failed to start thread")
        throw err
      } finally {
        submittingRef.current = false
        if (mountedRef.current) setCreating(false)
      }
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
      registry?.runtime,
      resolvedCwd,
      resolvedEffort,
      resolvedMachine,
      resolvedModel,
      resolvedRuntime,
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
        </ScrollArea>
      }
      footer={
        <>
          <WorkThreadRuntimeBar
            thread={draftThread}
            machines={machines}
            canChangeAgent
            open={runtimePickerOpen}
            onOpenChange={setRuntimePickerOpen}
            stopping={creating}
            onUpdateThread={handleUpdateDraft}
            onStop={ignoreStop}
          />
          <Composer
            key={draftScopeKey}
            ref={composerRef}
            channel={WORK_DRAFT_CHANNEL_ID}
            context="dm"
            members={EMPTY_COMPOSER_MEMBERS}
            sendContract="deferred"
            hideAttach={false}
            hideEmoji={true}
            autoFocus={bp === "desktop"}
            deferEditorMount={isMobile}
            draftKey={draftScopeKey}
            placeholder={
              creating
                ? "Starting thread…"
                : resolvedMachine
                  ? `Ask ${compactRuntime}…`
                  : "Connect a machine to start…"
            }
            onDeferredSubmit={handleDeferredSubmit}
          />
        </>
      }
    />
  )
}
