"use client"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { community_bots_create_ask_bot } from "#paraglide/messages/community_bots_create_ask_bot"
import { community_bots_create_avatar_failed } from "#paraglide/messages/community_bots_create_avatar_failed"
import { community_bots_create_bot_setup_hint } from "#paraglide/messages/community_bots_create_bot_setup_hint"
import { community_bots_create_failed } from "#paraglide/messages/community_bots_create_failed"
import { community_bots_err_id_conflict } from "#paraglide/messages/community_bots_err_id_conflict"
import { community_bots_limit_reached_delete } from "#paraglide/messages/community_bots_limit_reached_delete"
import { community_bots_model_hint_choose } from "#paraglide/messages/community_bots_model_hint_choose"
import { community_bots_create_submit } from "#paraglide/messages/community_bots_create_submit"
import { community_bots_create_success } from "#paraglide/messages/community_bots_create_success"
import { community_bots_create_title } from "#paraglide/messages/community_bots_create_title"
import {
  community_bots_local_trigger_opening_chat,
} from "#paraglide/messages/community_bots_local_trigger_opening_chat"
import {
  community_channels_dm_mention_creating,
} from "#paraglide/messages/community_channels_dm_mention_creating"
import { community_social_profile_open_dm } from "#paraglide/messages/community_social_profile_open_dm"
import { BotMachineField } from "./bot-machine-field"
import {
  normalizeRuntimes,
  pickPreferredRuntimeSelection,
  readLastBotAgentPreferences,
  saveLastBotAgentSelection,
  selectRuntimeWithSavedCombo,
  type MachineSummary,
} from "@/lib/community/bots/machines"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"

import { createStore, useAtom, useCreateAtom } from "@tanstack/react-store";
import { useQueryClient } from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"
import { isAbortError } from "@/lib/errors"

import { useEffect, useMemo, useRef } from "react"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { toast } from "sonner"
import { toastApiError, type FeatureErrorMap } from "@/lib/api/client"
import {
  isPresenceOnline,
  requiresExplicitModel,
  validateRuntimeModelFormat,
  type ReasoningEffort,
} from "@alook/shared"


import { Bot } from "@/components/icons/lucide"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { Button } from "@/components/ui/button"
import { type AvatarDraft } from "@/components/avatar"
import { serializeBeamSeed } from "@/lib/avatar/seed-url"
import { useAvatarDraftPreview } from "@/hooks/use-avatar-draft-preview"
import { randomBotName } from "@/lib/community/bots/bot-random-name"

import { useMachines } from "@/hooks/community/use-machines"
import { useCreateBot, useUploadBotAvatar } from "@/hooks/community/use-bots"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { useUiHandlers } from "@/stores/community"
import { BotFormFields, BotRemoteMachinesField } from "./bot-form-fields"
import { BotRoleTemplatePicker } from "./bot-role-template-picker"
import { BotRuntimeFields } from "./bot-runtime-fields"
import {
  findBotRoleUiMeta,
  loadBotTemplateMemoryMd,
  type BotRoleTemplateId,
} from "@/lib/community/bots/bot-role-templates"
import {
  type BotCreateFieldErrors,
  hasBotCreateFieldErrors,
  validateBotCreateFields,
} from "./bot-form-validation"
import type { BotSummary } from "@/hooks/community/use-bots"

// Stable initial seed avoids hydration mismatch (real seed is rerolled on mount).
const INITIAL_AVATAR = serializeBeamSeed("initial")

type CreateBotBaseline = {
  signal: AbortSignal
  name: string
  description: string
  templateId: BotRoleTemplateId | null
  avatarImage: string
  machineId: string
  runtime: string
  model: string | null
  reasoningEffort: ReasoningEffort | null
}

/** First online (selectable) machine id, or "" if none. */
export function firstOnlineMachineId(machines: MachineSummary[]): string {
  return machines.find((m) => isPresenceOnline(m.status))?.id ?? ""
}

const CREATE_BOT_ERROR_MAP: FeatureErrorMap = {
  bot_id_conflict: () => community_bots_err_id_conflict(),
  bot_limit_reached: () => community_bots_limit_reached_delete(),
  bot_model_required: () => community_bots_model_hint_choose(),
}

export function CreateBotSheet({
  open,
  onOpenChange,
  onCreated,
  avatarSeed,
  onAskBotToCreate,
  askingBotToCreate = false,
  onOpenMachines,
  initialTemplateId = null,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated?: (bot: BotSummary) => void | Promise<void>
  avatarSeed?: string
  onAskBotToCreate?: () => void | Promise<void>
  askingBotToCreate?: boolean
  onOpenMachines?: () => void
  initialTemplateId?: BotRoleTemplateId | null
}) {
  const source = useCommunityViewSource("create-bot", open)
  const client = useQueryClient()
  const accountId = useOptionalCommunityDbRegistry()?.accountId ?? ""
  const uiHandlers = useUiHandlers()
  const handleOpenChange = (next: boolean) => { if (!next) source.retire(); onOpenChange(next) }
  const { machines } = useMachines()
  const create = useCreateBot()
  const uploadBotAvatar = useUploadBotAvatar()
  const [name, setName] = useAtom(useCreateAtom(""))
  const [description, setDescription] = useAtom(useCreateAtom(""))
  const [templateId, setTemplateId] = useAtom(useCreateAtom<BotRoleTemplateId | null>(initialTemplateId))
  const [appliedTemplateDescription, setAppliedTemplateDescription] = useAtom(useCreateAtom<string | null>(null))
  const [machineId, setMachineId] = useAtom(useCreateAtom<string>(""))
  const [runtime, setRuntime] = useAtom(useCreateAtom<string>(""))
  const [model, setModel] = useAtom(useCreateAtom<string | null>(null))
  const [reasoningEffort, setReasoningEffort] = useAtom(useCreateAtom<ReasoningEffort | null>(null))
  const [allowRemoteMachines, setAllowRemoteMachines] = useAtom(useCreateAtom(true))
  const [fieldErrors, setFieldErrors] = useAtom(useCreateAtom<BotCreateFieldErrors>({}))
  const [avatarDraft, setAvatarDraft] = useAtom(useCreateAtom<AvatarDraft>({
    kind: "procedural",
    image: INITIAL_AVATAR,
  }))
  const [baseline, setBaseline] = useAtom(useCreateAtom<CreateBotBaseline | null>(null))
  const [lastUsedRuntime, setLastUsedRuntime] = useAtom(useCreateAtom<string | null>(null))
  const [submitting, setSubmitting] = useAtom(useCreateAtom(false))
  const submittingRef = useRef(false)
  useAvatarDraftPreview(avatarDraft)

  const selectedMachine = machines.find((m) => m.id === machineId)
  const runtimeOptions = useMemo(() => normalizeRuntimes(selectedMachine), [selectedMachine])
  const selectedCatalogModelIds = useMemo(
    () => runtimeOptions.find((item) => item.id === runtime)?.reasoning?.models.map((item) => item.id),
    [runtimeOptions, runtime],
  )
  const liveModelFormatError = validateRuntimeModelFormat(runtime, model, selectedCatalogModelIds)
  // Randomize name + avatar on client mount (not during SSR — Math.random would
  // hydration-mismatch). Fires once per sheet open.
  const initialization = useMemo(() => ({ scope: [source.signal], store: createStore(false) }), [source.signal]).store
  useEffect(() => {
    if (!open || initialization.get()) return
    initialization.setState(() => true)
    const initialName = randomBotName()
    const initialAvatarImage = serializeBeamSeed(avatarSeed ?? crypto.randomUUID())
    const initialTemplate = findBotRoleUiMeta(initialTemplateId)
    const initialDescription = initialTemplate?.shortSummary ?? ""
    setName(initialName)
    setAvatarDraft({
      kind: "procedural",
      image: initialAvatarImage,
    })
    setTemplateId(initialTemplate?.id ?? null)
    setAppliedTemplateDescription(initialTemplate ? initialDescription : null)
    setDescription(initialDescription)
    setMachineId("")
    setRuntime("")
    setModel(null)
    setReasoningEffort(null)
    setAllowRemoteMachines(true)
    setFieldErrors({})
    setLastUsedRuntime(readLastBotAgentPreferences(accountId).lastRuntime ?? null)
    setBaseline({
      signal: source.signal,
      name: initialName,
      description: initialDescription,
      templateId: initialTemplate?.id ?? null,
      avatarImage: initialAvatarImage,
      machineId: "",
      runtime: "",
      model: null,
      reasoningEffort: null,
    })
  }, [
    open, accountId, avatarSeed, initialTemplateId, initialization, source.signal, setName,
    setAvatarDraft, setTemplateId, setAppliedTemplateDescription, setDescription, setMachineId,
    setRuntime, setModel, setReasoningEffort, setAllowRemoteMachines, setFieldErrors,
    setLastUsedRuntime, setBaseline,
  ])

  // Auto-select sensible defaults once machine data arrives. useMachines()
  // loads async, so `machines` is often [] on the open transition and
  // populates a tick later — this reacts to that. Each write is guarded on the
  // target being "" so a presence refetch never overwrites a made choice.
  useEffect(() => {
    if (!open) return
    if (machineId === "") {
      const next = firstOnlineMachineId(machines)
      if (next) {
        setMachineId(next)
        setBaseline((current) =>
          current && current.signal === source.signal && current.machineId === ""
            ? { ...current, machineId: next }
            : current,
        )
      }
      return
    }
    if (runtime === "") {
      const picked = pickPreferredRuntimeSelection(accountId, runtimeOptions)
      if (picked.runtime) {
        setRuntime(picked.runtime)
        setModel(picked.model)
        setReasoningEffort(picked.reasoningEffort)
        setBaseline((current) =>
          current && current.signal === source.signal && current.runtime === ""
            ? { ...current, runtime: picked.runtime, model: picked.model, reasoningEffort: picked.reasoningEffort }
            : current,
        )
      }
    }
  }, [
    open, accountId, machines, runtimeOptions, machineId, runtime, source.signal,
    setMachineId, setRuntime, setModel, setReasoningEffort, setBaseline,
  ])

  const selectedTemplate = findBotRoleUiMeta(templateId)
  const hasOnlineMachine = machines.some((m) => isPresenceOnline(m.status))
  const selectedMachineOnline = selectedMachine
    ? isPresenceOnline(selectedMachine.status)
    : hasOnlineMachine
  const isSubmitting = submitting || create.isPending || uploadBotAvatar.isPending
  const dirty = Boolean(
    open &&
    baseline &&
    baseline.signal === source.signal &&
    (
      name !== baseline.name ||
      description !== baseline.description ||
      templateId !== baseline.templateId ||
      machineId !== baseline.machineId ||
      runtime !== baseline.runtime ||
      model !== baseline.model ||
      reasoningEffort !== baseline.reasoningEffort ||
      !allowRemoteMachines ||
      avatarDraft.kind !== "procedural" ||
      avatarDraft.image !== baseline.avatarImage
    ),
  )

  function selectTemplate(nextId: BotRoleTemplateId | null) {
    const nextTemplate = findBotRoleUiMeta(nextId)
    setTemplateId(nextTemplate?.id ?? null)
    trackAnalyticsEvent({
      kind: "interaction",
      name: "bot_template.select",
      surface: "bot_create",
      target: nextTemplate?.id ?? "blank",
    })
    const canReplaceDescription =
      description.trim() === "" ||
      (appliedTemplateDescription !== null && description === appliedTemplateDescription)
    if (nextTemplate) {
      const nextSummary = nextTemplate.shortSummary
      if (canReplaceDescription) {
        setDescription(nextSummary)
        setAppliedTemplateDescription(nextSummary)
      }
    } else if (appliedTemplateDescription !== null && description === appliedTemplateDescription) {
      setDescription("")
      setAppliedTemplateDescription(null)
    } else {
      setAppliedTemplateDescription(null)
    }
  }

  function shuffleName() {
    setName(randomBotName())
    setFieldErrors((prev) => ({ ...prev, name: undefined }))
  }

  function updateName(value: string) {
    setName(value)
    if (fieldErrors.name && value.trim()) {
      setFieldErrors((prev) => ({ ...prev, name: undefined }))
    }
  }

  function selectMachine(id: string) {
    setMachineId(id)
    const picked = pickPreferredRuntimeSelection(accountId, normalizeRuntimes(machines.find((m) => m.id === id)))
    setRuntime(picked.runtime)
    setModel(picked.model)
    setReasoningEffort(picked.reasoningEffort)
    setFieldErrors((prev) => ({ ...prev, machineId: undefined, model: undefined }))
  }

  function selectRuntime(id: string) {
    const combo = selectRuntimeWithSavedCombo(accountId, runtimeOptions, id)
    setRuntime(id)
    setModel(combo.model)
    setReasoningEffort(combo.reasoningEffort)
    setFieldErrors((prev) => ({ ...prev, runtime: undefined, model: undefined }))
  }

  function handleModelChange(nextModel: string | null) {
    setModel(nextModel)
    setFieldErrors((prev) => ({ ...prev, model: undefined }))
    if (runtime) {
      saveLastBotAgentSelection(accountId, runtime, { model: nextModel, reasoningEffort })
    }
  }

  function handleReasoningEffortChange(nextEffort: ReasoningEffort | null) {
    setReasoningEffort(nextEffort)
    if (runtime) {
      saveLastBotAgentSelection(accountId, runtime, { model, reasoningEffort: nextEffort })
    }
  }

  async function submit() {
    if (submittingRef.current) return
    if (["create-command", "avatar-command"].some((kind) => client.isMutating({ mutationKey: [...communityKeys.bots(), kind], exact: true, predicate: (mutation) => (mutation.state.variables as { input?: { assertActive?: { signal: AbortSignal } } }).input?.assertActive?.signal === source.signal }) > 0)) return
    const assert = source.capture()
    assert()
    const nextErrors = validateBotCreateFields({
      name,
      machineId,
      runtime,
      model,
      catalogModelIds: selectedCatalogModelIds,
    })
    setFieldErrors(nextErrors)
    if (hasBotCreateFieldErrors(nextErrors)) return

    submittingRef.current = true
    setSubmitting(true)
    try {
      const memoryMd = selectedTemplate && selectedMachineOnline
        ? await loadBotTemplateMemoryMd(selectedTemplate.id)
        : undefined
      assert()
      const data = await create.mutateAsync({
        assertActive: assert,
        name: name.trim(),
        description: description.trim() || undefined,
        machineId,
        runtime,
        image: avatarDraft.kind === "procedural" ? avatarDraft.image : undefined,
        model,
        reasoningEffort,
        allowRemoteMachines,
        ...(memoryMd !== undefined ? { memoryMd } : {}),
      })
      assert()
      saveLastBotAgentSelection(accountId, runtime, { model, reasoningEffort })
      if (selectedTemplate && memoryMd !== undefined) {
        trackAnalyticsEvent({
          kind: "feature",
          name: "bot_template.apply",
          surface: "bot_create",
          target: selectedTemplate.id,
          outcome: "ok",
        })
      }
      // Bots don't have an id until creation resolves — the photo upload is
      // deferred until now so a cropped-then-cancelled dialog never uploads
      // anything. Surface an upload failure without blocking on it; the bot
      // itself was already created successfully.
      let avatarFailed = false
      if (avatarDraft.kind === "photo" && avatarDraft.file) {
        try {
          await uploadBotAvatar.mutateAsync({ botId: data.bot.id, file: avatarDraft.file, assertActive: assert })
          assert()
        } catch (e) {
          try { assert() } catch { return }
          if (isAbortError(e)) return
          avatarFailed = true
          toastApiError(e, community_bots_create_avatar_failed(), assert)
        }
      }
      const dmId = data.dmId
      const openDmAction = dmId
        ? {
            label: community_social_profile_open_dm(),
            onClick: () => {
              uiHandlers.cancelPendingNavigation?.()
              uiHandlers.navigatePath?.(`/c/me/${dmId}`)
            },
          }
        : undefined
      if (!avatarFailed) {
        toast.success(
          community_bots_create_success({ name: name.trim() }),
          openDmAction ? { action: openDmAction } : undefined,
        )
      }
      assert()
      await onCreated?.(data.bot)
      assert()
      handleOpenChange(false)
    } catch (e) {
      if (isAbortError(e)) return
      toastApiError(e, community_bots_create_failed(), { assertActive: assert, map: CREATE_BOT_ERROR_MAP })
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  const handleOpenMachines = () => {
    if (onOpenMachines) {
      onOpenMachines()
      return
    }
    const singleOfflineMachine = machines.length === 1 && !isPresenceOnline(machines[0]!.status)
      ? machines[0]!
      : null
    const href = singleOfflineMachine
      ? `/c/me/machines?reconnect=${encodeURIComponent(singleOfflineMachine.id)}`
      : "/c/me/machines"
    handleOpenChange(false)
    uiHandlers.cancelPendingNavigation?.()
    uiHandlers.navigatePath?.(href)
  }

  return (
    <CommunitySheet
      open={open}
      onOpenChange={handleOpenChange}
      dirty={dirty && !isSubmitting}
      title={community_bots_create_title()}
      bodyClassName="flex flex-col gap-6"
      footer={(requestClose) => (
        <>
          <Button variant="outline" onClick={requestClose}>
            {common_action_cancel()}
          </Button>
          <Button
            onClick={submit}
            disabled={
              isSubmitting
              || (requiresExplicitModel(runtime) && !model?.trim())
              || Boolean(liveModelFormatError)
            }
          >
            {isSubmitting ? community_channels_dm_mention_creating() : community_bots_create_submit()}
          </Button>
        </>
      )}
    >
          {onAskBotToCreate ? (
            <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2">
              <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                <Bot aria-hidden="true" className="size-4 shrink-0" />
                <span className="truncate">{community_bots_create_bot_setup_hint()}</span>
              </div>
              <Button
                variant="outline"
                size="sm"
                type="button"
                onClick={() => void onAskBotToCreate()}
                disabled={askingBotToCreate}
                aria-busy={askingBotToCreate}
                className="h-9 shrink-0 sm:h-7"
              >
                {askingBotToCreate ? community_bots_local_trigger_opening_chat() : community_bots_create_ask_bot()}
              </Button>
            </div>
          ) : null}
          <BotFormFields
            avatarDraft={avatarDraft}
            onAvatarChange={setAvatarDraft}
            name={name}
            setName={updateName}
            onShuffle={shuffleName}
            description={description}
            setDescription={setDescription}
            nameError={fieldErrors.name}
          />

          <BotRoleTemplatePicker
            value={templateId}
            onChange={selectTemplate}
            selectedMachineOnline={selectedMachineOnline}
          />

          <BotMachineField machines={machines} machineId={machineId} onChange={selectMachine} onOpenMachines={handleOpenMachines} error={fieldErrors.machineId} />

          {selectedMachine && (
            <div className="flex flex-col gap-2">
              <BotRuntimeFields
                machineId={selectedMachine.id}
                options={runtimeOptions}
                runtime={runtime}
                model={model}
                daemonVersion={selectedMachine?.daemonVersion}
                reasoningEffort={reasoningEffort}
                lastUsedRuntime={lastUsedRuntime}
                onRuntimeChange={selectRuntime}
                resetModelOnRuntimeChange={false}
                onModelChange={handleModelChange}
                onReasoningEffortChange={handleReasoningEffortChange}
                radioName="bot-runtime"
                runtimeError={fieldErrors.runtime}
                modelError={fieldErrors.model ?? liveModelFormatError}
                disableUnhealthyOptions
                onOpenMachines={handleOpenMachines}
              />
            </div>
          )}

          <BotRemoteMachinesField
            checked={allowRemoteMachines}
            onCheckedChange={setAllowRemoteMachines}
            disabled={isSubmitting}
          />
    </CommunitySheet>
  )
}
