"use client"

import * as m from "#paraglide/messages"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { community_bots_edit_description } from "#paraglide/messages/community_bots_edit_description"
import { community_bots_edit_title } from "#paraglide/messages/community_bots_edit_title"
import {
  community_bots_edit_offline_runtime_hint,
} from "#paraglide/messages/community_bots_edit_offline_runtime_hint"
import {
  community_bots_edit_switch_runtime_confirm,
} from "#paraglide/messages/community_bots_edit_switch_runtime_confirm"
import {
  community_bots_edit_switch_runtime_desc,
} from "#paraglide/messages/community_bots_edit_switch_runtime_desc"
import {
  community_bots_edit_switch_runtime_title,
} from "#paraglide/messages/community_bots_edit_switch_runtime_title"
import { community_bots_privacy_bot_label } from "#paraglide/messages/community_bots_privacy_bot_label"
import {
  community_bots_privacy_reconnect_machine,
} from "#paraglide/messages/community_bots_privacy_reconnect_machine"
import { community_settings_saving } from "#paraglide/messages/community_settings_saving"
import { common_action_save } from "#paraglide/messages/common_action_save"
import { createStore, useAtom, useCreateAtom } from "@tanstack/react-store";
import { useQueryClient } from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"
import { isAbortError } from "@/lib/errors"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"

import { useEffect, useMemo } from "react"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { toast } from "sonner"
import { toastApiError, type FeatureErrorMap } from "@/lib/api/client"
import { WifiOff } from "@/components/icons/lucide"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import {
  type AvatarDraft,
  isPhotoAvatarUrl,
} from "@/components/avatar"
import { serializeBeamSeed, parseBeamSeed } from "@/lib/avatar/seed-url"
import { useAvatarDraftPreview } from "@/hooks/use-avatar-draft-preview"
import { useUpdateBot, useUploadBotAvatar, type BotSummary } from "@/hooks/community/use-bots"
import { useMachines } from "@/hooks/community/use-machines"
import { useUiHandlers } from "@/stores/community"
import { BotFormFields, BotRemoteMachinesField } from "./bot-form-fields"
import { BotRuntimeFields } from "./bot-runtime-fields"
import { validateBotModel } from "./bot-form-validation"
import { randomBotName } from "@/lib/community/bots/bot-random-name"
import {
  normalizeRuntimes,
  readLastBotAgentPreferences,
  saveLastBotAgentSelection,
  selectRuntimeWithSavedCombo,
} from "@/lib/community/bots/machines"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { isPresenceOnline, requiresExplicitModel, validateRuntimeModelFormat, type ReasoningEffort } from "@alook/shared"

function draftFromBot(bot: BotSummary): AvatarDraft {
  if (isPhotoAvatarUrl(bot.image)) return { kind: "photo", file: null, previewUrl: bot.image! }
  // A stored beam seed persists; a legacy `avatar:{shape…}` config or null
  // falls back to a beam seeded by the bot id.
  return { kind: "procedural", image: parseBeamSeed(bot.image) ? bot.image! : serializeBeamSeed(bot.id) }
}

type EditBotBaseline = {
  botId: string
  name: string
  description: string
  model: string | null
  reasoningEffort: ReasoningEffort | null
  runtime: string
  allowRemoteMachines: boolean
  avatarDraft: AvatarDraft
}

function isAvatarDraftEqual(left: AvatarDraft, right: AvatarDraft): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === "procedural" && right.kind === "procedural") {
    return left.image === right.image
  }
  if (left.kind === "photo" && right.kind === "photo") {
    return left.file === right.file && left.previewUrl === right.previewUrl
  }
  return false
}

const EDIT_BOT_ERROR_MAP: FeatureErrorMap = {
  bot_codex_variant_required: () => m.community_bots_err_codex_variant_required(),
  bot_model_required: () => m.community_bots_model_hint_choose(),
  bot_not_bound: () => m.community_bots_err_not_bound(),
  bot_offline: () => m.community_bots_err_offline_config(),
  bot_runtime_unavailable: () => m.community_bots_err_runtime_unavailable(),
  bot_runtime_unhealthy: () => m.community_bots_err_runtime_unhealthy(),
  bot_thinking_effort_unsupported: (params) =>
    m.community_bots_err_thinking_effort_unsupported({ effort: String(params?.effort ?? "") }),
}

export function EditBotSheet({
  bot,
  open,
  onOpenChange,
  onOpenMachines,
}: {
  // Nullable — the caller (`bot-list.tsx`) keeps this sheet mounted at all
  // times so the open/close transition always has a "closed" state to
  // animate from (mounting it fresh already-open, like the old
  // `{editing && <EditBotSheet .../>}` gate did, skips the enter animation
  // entirely). `bot` is only null before the first-ever edit.
  bot: BotSummary | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onOpenMachines?: (machineId?: string) => void
}) {
  const uiHandlers = useUiHandlers()
  const source = useCommunityViewSource("edit-bot:" + (bot?.id ?? "none"), open && !!bot)
  const client = useQueryClient()
  const accountId = useOptionalCommunityDbRegistry()?.accountId ?? ""
  const handleOpenChange = (next: boolean) => { if (!next) source.retire(); onOpenChange(next) }
  const [name, setName] = useAtom(useCreateAtom(bot?.name ?? ""))
  const [description, setDescription] = useAtom(useCreateAtom(bot?.description ?? ""))
  const [model, setModel] = useAtom(useCreateAtom<string | null>(bot?.modelName ?? null))
  const [reasoningEffort, setReasoningEffort] = useAtom(useCreateAtom<ReasoningEffort | null>(bot?.reasoningEffort ?? null))
  const [runtime, setRuntime] = useAtom(useCreateAtom(bot?.runtime ?? ""))
  const [allowRemoteMachines, setAllowRemoteMachines] = useAtom(useCreateAtom(bot?.allowRemoteMachines ?? true))
  const [confirmProviderSwitch, setConfirmProviderSwitch] = useAtom(useCreateAtom(false))
  const [lastUsedRuntime, setLastUsedRuntime] = useAtom(useCreateAtom<string | null>(null))
  const [nameError, setNameError] = useAtom(useCreateAtom<string | undefined>(undefined))
  const [modelError, setModelError] = useAtom(useCreateAtom<string | undefined>(undefined))
  const [avatarDraft, setAvatarDraft] = useAtom(useCreateAtom<AvatarDraft>(((): AvatarDraft =>
    bot ? draftFromBot(bot) : { kind: "procedural", image: serializeBeamSeed("initial") })()))
  const [baseline, setBaseline] = useAtom(useCreateAtom<EditBotBaseline | null>(((): EditBotBaseline | null =>
    bot
      ? {
          botId: bot.id,
          name: bot.name,
          description: bot.description ?? "",
          model: bot.modelName ?? null,
          reasoningEffort: bot.reasoningEffort ?? null,
          runtime: bot.runtime,
          allowRemoteMachines: bot.allowRemoteMachines ?? true,
          avatarDraft: draftFromBot(bot),
        }
      : null)()))
  useAvatarDraftPreview(avatarDraft)
  const update = useUpdateBot()
  const uploadBotAvatar = useUploadBotAvatar()
  const { machines } = useMachines()
  const selectedMachine = machines.find((machine) => machine.id === bot?.machineId)
  const machineOffline = Boolean(selectedMachine && !isPresenceOnline(selectedMachine.status))
  const runtimeOptions = useMemo(() => {
    const options = normalizeRuntimes(selectedMachine, runtime)
    if (runtime && !options.some((option) => option.id === runtime)) {
      options.push({ id: runtime, unhealthy: true })
    }
    return options
  }, [selectedMachine, runtime])
  const selectedCatalogModelIds = useMemo(
    () => runtimeOptions.find((option) => option.id === runtime)?.reasoning?.models.map((item) => item.id),
    [runtimeOptions, runtime],
  )
  const modelOrRuntimeChanged = Boolean(bot && (model !== (bot.modelName ?? null) || runtime !== bot.runtime))
  const liveModelFormatError = modelOrRuntimeChanged
    ? validateRuntimeModelFormat(runtime, model, selectedCatalogModelIds)
    : undefined

  // Re-sync the form fields from `bot` each time a *new* edit target opens
  // (keyed by id, not by every `bot` reference change — the parent's
  // `editingBot` never resets to null, so this only re-fires when the user
  // actually picks a different bot to edit).
  const initialization = useMemo(() => ({ scope: [source.signal], store: createStore(false) }), [source.signal]).store
  useEffect(() => {
    if (!open || !bot) return
    if (initialization.get()) return
    initialization.setState(() => true)
    const initialAvatar = draftFromBot(bot)
    const initialDescription = bot.description ?? ""
    const initialModel = bot.modelName ?? null
    const initialEffort = bot.reasoningEffort ?? null
    const initialAllowRemote = bot.allowRemoteMachines ?? true
    setName(bot.name)
    setDescription(initialDescription)
    setModel(initialModel)
    setReasoningEffort(initialEffort)
    setRuntime(bot.runtime)
    setAllowRemoteMachines(initialAllowRemote)
    setAvatarDraft(initialAvatar)
    setBaseline({
      botId: bot.id,
      name: bot.name,
      description: initialDescription,
      model: initialModel,
      reasoningEffort: initialEffort,
      runtime: bot.runtime,
      allowRemoteMachines: initialAllowRemote,
      avatarDraft: initialAvatar,
    })
    setNameError(undefined)
    setModelError(undefined)
    setConfirmProviderSwitch(false)
    setLastUsedRuntime(readLastBotAgentPreferences(accountId).lastRuntime ?? null)
  }, [
    open, bot, accountId, initialization, setName, setDescription, setModel, setReasoningEffort,
    setRuntime, setAllowRemoteMachines, setAvatarDraft, setBaseline, setNameError, setModelError,
    setConfirmProviderSwitch, setLastUsedRuntime,
  ])

  const isSubmitting = update.isPending || uploadBotAvatar.isPending
  const dirty = Boolean(
    open &&
    bot &&
    baseline &&
    baseline.botId === bot.id &&
    (
      name !== baseline.name ||
      description !== baseline.description ||
      model !== baseline.model ||
      reasoningEffort !== baseline.reasoningEffort ||
      runtime !== baseline.runtime ||
      allowRemoteMachines !== baseline.allowRemoteMachines ||
      !isAvatarDraftEqual(avatarDraft, baseline.avatarDraft)
    ),
  )

  function updateName(value: string) {
    setName(value)
    if (nameError && value.trim()) setNameError(undefined)
  }

  function shuffleName() {
    setName(randomBotName())
    setNameError(undefined)
  }

  async function performSubmit() {
    if (!bot || ["update-command", "avatar-command"].some((kind) => client.isMutating({ mutationKey: [...communityKeys.bots(), kind], exact: true, predicate: (mutation) => (mutation.state.variables as { input?: { assertActive?: { signal: AbortSignal } } }).input?.assertActive?.signal === source.signal }) > 0)) return
    const assert = source.capture()
    assert()
    if (!name.trim()) {
      setNameError(m.community_bots_form_name_required())
      return
    }
    const nextModelError = modelOrRuntimeChanged
      ? validateBotModel(model, runtime, selectedCatalogModelIds)
      : undefined
    if (nextModelError) {
      setModelError(nextModelError)
      return
    }
    const trimmedName = name.trim()
    const trimmedDescription = description.trim()
    const nameChanged = trimmedName !== (baseline?.name ?? bot.name).trim()
    const descriptionChanged = trimmedDescription !== (baseline?.description ?? bot.description ?? "").trim()
    const modelChanged = model !== (bot.modelName ?? null)
    const runtimeChanged = runtime !== bot.runtime
    const reasoningEffortChanged = reasoningEffort !== (bot.reasoningEffort ?? null)
    const remoteMachinesChanged = allowRemoteMachines !== (bot.allowRemoteMachines ?? true)
    try {
      // Sequence matters — only attempt the avatar upload AFTER the
      // name/description update resolves, inside the same try block, so a
      // failed field update never triggers an upload.
      const result = await update.mutateAsync({
        assertActive: assert,
        id: bot.id,
        ...(nameChanged ? { name: trimmedName } : {}),
        ...(descriptionChanged ? { description: trimmedDescription } : {}),
        image: avatarDraft.kind === "procedural" ? avatarDraft.image : undefined,
        // Only send `model` when it actually changed, so an unrelated edit
        // never triggers a stop-and-rewake.
        ...(modelChanged ? { model } : {}),
        ...(runtimeChanged ? { runtime } : {}),
        ...(reasoningEffortChanged ? { reasoningEffort } : {}),
        ...(remoteMachinesChanged ? { allowRemoteMachines } : {}),
      })
      assert()
      if (runtimeChanged || modelChanged || reasoningEffortChanged) {
        saveLastBotAgentSelection(accountId, runtime, { model, reasoningEffort })
      }
      let avatarFailed = false
      if (avatarDraft.kind === "photo" && avatarDraft.file) {
        try {
          await uploadBotAvatar.mutateAsync({ botId: bot.id, file: avatarDraft.file, assertActive: assert })
          assert()
        } catch (e) {
          try { assert() } catch { return }
          if (isAbortError(e)) return
          avatarFailed = true
          toastApiError(e, m.community_bots_edit_avatar_failed(), assert)
        }
      }
      if (!avatarFailed) {
        if ((runtimeChanged || modelChanged) && result.application === "saved_not_applied") {
          toast.success(m.community_bots_edit_runtime_saved_offline())
        } else if (runtimeChanged) {
          toast.success(m.community_bots_edit_runtime_switched({ runtime: runtimeLabel(runtime) }))
        } else if (modelChanged) {
          toast.success(
            m.community_bots_edit_model_saved({
              model: model ?? m.community_settings_server_theme_default(),
            }),
          )
        } else if (reasoningEffortChanged) {
          toast.success(
            result.application === "next_turn"
              ? m.community_bots_edit_effort_next_reply()
              : m.community_bots_edit_effort_offline(),
          )
        } else if (remoteMachinesChanged && !allowRemoteMachines) {
          toast.success(m.community_bots_edit_remote_stopped())
        } else {
          toast.success(m.community_bots_edit_updated())
        }
      }
      assert()
      handleOpenChange(false)
    } catch (e) {
      if (isAbortError(e)) return
      toastApiError(e, m.community_bots_edit_failed(), { assertActive: assert, map: EDIT_BOT_ERROR_MAP })
    }
  }

  function submit() {
    if (!bot || !dirty) return
    if (!name.trim()) {
      setNameError(m.community_bots_form_name_required())
      return
    }
    const nextModelError = modelOrRuntimeChanged
      ? validateBotModel(model, runtime, selectedCatalogModelIds)
      : undefined
    if (nextModelError) {
      setModelError(nextModelError)
      return
    }
    if (runtime !== bot.runtime) {
      setConfirmProviderSwitch(true)
      return
    }
    void performSubmit()
  }

  const handleOpenMachines = (reconnectMachineId?: string) => {
    if (onOpenMachines) {
      onOpenMachines(reconnectMachineId)
      return
    }
    const href = reconnectMachineId
      ? `/c/me/machines?reconnect=${encodeURIComponent(reconnectMachineId)}`
      : "/c/me/machines"
    handleOpenChange(false)
    uiHandlers.cancelPendingNavigation?.()
    uiHandlers.navigatePath?.(href)
  }

  return (
    <>
      <CommunitySheet
        open={open}
        onOpenChange={handleOpenChange}
        dirty={dirty && !isSubmitting}
        title={community_bots_edit_title({
          name: bot?.name ?? community_bots_privacy_bot_label().toLowerCase(),
        })}
        description={community_bots_edit_description()}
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
                || !bot
                || !dirty
                || (requiresExplicitModel(runtime) && !model?.trim())
                || Boolean(liveModelFormatError)
              }
            >
              {update.isPending ? community_settings_saving() : common_action_save()}
            </Button>
          </>
        )}
      >
          <BotFormFields
            avatarDraft={avatarDraft}
            onAvatarChange={setAvatarDraft}
            name={name}
            setName={updateName}
            onShuffle={shuffleName}
            description={description}
            setDescription={setDescription}
            nameError={nameError}
          />
          {bot && (
            <div className="flex flex-col gap-3">
              {machineOffline ? (
                <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
                  <WifiOff aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1">
                    {community_bots_edit_offline_runtime_hint()}
                  </span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0"
                    onClick={() => handleOpenMachines(selectedMachine?.id)}
                  >
                    {community_bots_privacy_reconnect_machine()}
                  </Button>
                </div>
              ) : null}
              <BotRuntimeFields
                machineId={selectedMachine?.id}
                options={runtimeOptions}
                runtime={runtime}
                model={model}
                daemonVersion={selectedMachine?.daemonVersion}
                reasoningEffort={reasoningEffort}
                lastUsedRuntime={lastUsedRuntime}
                resetModelOnRuntimeChange={false}
                onRuntimeChange={(next) => {
                  const combo = selectRuntimeWithSavedCombo(accountId, runtimeOptions, next)
                  setRuntime(next)
                  setModel(combo.model)
                  setReasoningEffort(combo.reasoningEffort)
                  setModelError(undefined)
                }}
                onModelChange={(next) => {
                  setModel(next)
                  setModelError(undefined)
                  if (runtime) saveLastBotAgentSelection(accountId, runtime, { model: next, reasoningEffort })
                }}
                onReasoningEffortChange={(next) => {
                  setReasoningEffort(next)
                  if (runtime) saveLastBotAgentSelection(accountId, runtime, { model, reasoningEffort: next })
                }}
                modelError={modelError ?? liveModelFormatError}
                onOpenMachines={() => handleOpenMachines()}
              />
              <BotRemoteMachinesField
                checked={allowRemoteMachines}
                onCheckedChange={setAllowRemoteMachines}
                disabled={isSubmitting}
              />
            </div>
          )}
      </CommunitySheet>
      <ConfirmDialog
        open={confirmProviderSwitch}
        onOpenChange={setConfirmProviderSwitch}
        title={community_bots_edit_switch_runtime_title()}
        description={community_bots_edit_switch_runtime_desc({
          from: runtimeLabel(bot?.runtime ?? ""),
          to: runtimeLabel(runtime),
        })}
        confirmLabel={community_bots_edit_switch_runtime_confirm()}
        confirmVariant="destructive"
        onConfirm={() => {
          setConfirmProviderSwitch(false)
          void performSubmit()
        }}
      />
    </>
  )
}
