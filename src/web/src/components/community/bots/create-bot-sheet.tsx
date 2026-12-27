"use client"
import { BotMachineField } from "./bot-machine-field"
import { normalizeRuntimes, firstHealthyRuntimeId, type MachineSummary } from "@/lib/community/bots/machines"

import { createStore, useAtom, useCreateAtom } from "@tanstack/react-store";
import { useQueryClient } from "@tanstack/react-query"
import { communityKeys } from "@/lib/query-keys"
import { isAbortError } from "@/lib/errors"

import { useEffect, useMemo } from "react"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { toast } from "sonner"
import { toastApiError } from "@/lib/api/client"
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
import { useUiHandlers } from "@/stores/community"
import { BotFormFields, BotRemoteMachinesField } from "./bot-form-fields"
import { BotRuntimeFields } from "./bot-runtime-fields"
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
  avatarImage: string
  machineId: string
  runtime: string
}

/** First online (selectable) machine id, or "" if none. */
export function firstOnlineMachineId(machines: MachineSummary[]): string {
  return machines.find((m) => isPresenceOnline(m.status))?.id ?? ""
}

export function CreateBotSheet({
  open,
  onOpenChange,
  onCreated,
  avatarSeed,
  onAskBotToCreate,
  askingBotToCreate = false,
  onOpenMachines,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onCreated?: (bot: BotSummary) => void | Promise<void>
  avatarSeed?: string
  onAskBotToCreate?: () => void | Promise<void>
  askingBotToCreate?: boolean
  onOpenMachines?: () => void
}) {
  const source = useCommunityViewSource("create-bot", open)
  const client = useQueryClient()
  const uiHandlers = useUiHandlers()
  const handleOpenChange = (next: boolean) => { if (!next) source.retire(); onOpenChange(next) }
  const { machines } = useMachines()
  const create = useCreateBot()
  const uploadBotAvatar = useUploadBotAvatar()
  const [name, setName] = useAtom(useCreateAtom(""))
  const [description, setDescription] = useAtom(useCreateAtom(""))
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
    setName(initialName)
    setAvatarDraft({
      kind: "procedural",
      image: initialAvatarImage,
    })
    setDescription("")
    setMachineId("")
    setRuntime("")
    setModel(null)
    setReasoningEffort(null)
    setAllowRemoteMachines(true)
    setFieldErrors({})
    setBaseline({
      signal: source.signal,
      name: initialName,
      avatarImage: initialAvatarImage,
      machineId: "",
      runtime: "",
    })
  }, [open, avatarSeed, initialization, source.signal, setName, setAvatarDraft, setDescription, setMachineId, setRuntime, setModel, setReasoningEffort, setAllowRemoteMachines, setFieldErrors, setBaseline])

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
      const next = firstHealthyRuntimeId(runtimeOptions)
      if (next) {
        setRuntime(next)
        setBaseline((current) =>
          current && current.signal === source.signal && current.runtime === ""
            ? { ...current, runtime: next }
            : current,
        )
      }
    }
  }, [open, machines, runtimeOptions, machineId, runtime, source.signal, setMachineId, setRuntime, setBaseline])

  const isSubmitting = create.isPending || uploadBotAvatar.isPending
  const dirty = Boolean(
    open &&
    baseline &&
    baseline.signal === source.signal &&
    (
      name !== baseline.name ||
      description !== "" ||
      machineId !== baseline.machineId ||
      runtime !== baseline.runtime ||
      model !== null ||
      reasoningEffort !== null ||
      !allowRemoteMachines ||
      avatarDraft.kind !== "procedural" ||
      avatarDraft.image !== baseline.avatarImage
    ),
  )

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
    const nextMachine = machines.find((m) => m.id === id)
    setRuntime(firstHealthyRuntimeId(normalizeRuntimes(nextMachine)))
    // A model id is runtime-specific; a machine switch can change the runtime,
    // so drop any selected model back to Default.
    setModel(null)
    setReasoningEffort(null)
    setFieldErrors((prev) => ({ ...prev, machineId: undefined, model: undefined }))
  }

  function selectRuntime(id: string) {
    setRuntime(id)
    setFieldErrors((prev) => ({ ...prev, runtime: undefined }))
  }

  async function submit() {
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

    try {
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
      })
      assert()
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
          toastApiError(e, "Bot created, but the avatar photo failed to upload", assert)
        }
      }
      const dmId = data.dmId
      const openDmAction = dmId
        ? {
            label: "Open DM",
            onClick: () => {
              uiHandlers.cancelPendingNavigation?.()
              uiHandlers.navigatePath?.(`/c/me/${dmId}`)
            },
          }
        : undefined
      if (!avatarFailed) toast.success(`Created ${name.trim()}`, openDmAction ? { action: openDmAction } : undefined)
      assert()
      await onCreated?.(data.bot)
      assert()
      handleOpenChange(false)
    } catch (e) {
      if (isAbortError(e)) return
      toastApiError(e, "Couldn't create the bot", assert)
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
      title="Create a bot"
      bodyClassName="flex flex-col gap-6"
      footer={(requestClose) => (
        <>
          <Button variant="outline" onClick={requestClose}>
            Cancel
          </Button>
          <Button
            onClick={submit}
            disabled={
              isSubmitting
              || (requiresExplicitModel(runtime) && !model?.trim())
              || Boolean(liveModelFormatError)
            }
          >
            {create.isPending ? "Creating…" : "Create bot"}
          </Button>
        </>
      )}
    >
          {onAskBotToCreate ? (
            <div className="flex items-center justify-between gap-3 rounded-lg bg-muted/40 px-3 py-2">
              <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                <Bot aria-hidden="true" className="size-4 shrink-0" />
                <span className="truncate">Or let a bot set this up</span>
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
                {askingBotToCreate ? "Opening chat…" : "Ask your bot"}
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
                onRuntimeChange={selectRuntime}
                onModelChange={(next) => { setModel(next); setFieldErrors((prev) => ({ ...prev, model: undefined })) }}
                onReasoningEffortChange={setReasoningEffort}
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
