"use client"
import { useQuery,useMutation,useQueryClient,type UseQueryResult,type Query,type QueryKey,type MutateOptions } from "@tanstack/react-query"
import type { ApiRequestOptions } from "@/lib/api/client"
import { webSdk } from "@/lib/alook-sdk"
import {
beginCommunityProfileSeed,
writeCommunityProfilePatches,
retireCommunityProfile,
} from "@/lib/community/social/profile-seed"
import { communityKeys } from "@/lib/query-keys"
import type { CommunityProfilePatch } from "@/lib/community/models/people"
import { currentModelObservation, type ReasoningEffort } from "@alook/shared"
import { useCallback,useMemo } from "react"
import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { useCanonicalProfilesByUserId } from "@/lib/community-db/projections"
import { botProfilePatch, botUsageOptions, botsOptions, type BotSummary, type BotUsageResponse, type BotsResourceResponse } from "@/lib/community/bots/bots"
import {
  OwnerEgressDeniedError,
  withOwnerSign,
  type OwnerSignSpec,
} from "@/lib/owner-auth/egress-stub"
import { resolveBotForOwnerSign, resolveColdProtectionRequired } from "./resolve-bot-sign-meta"


import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import { useCommunityMutationOrigin as useBotMutationOrigin } from "./community-origin"

export type { BotUsageDay, BotTokenUsage, BotSummary, BotCapacitySummary, BotsResourceResponse } from "@/lib/community/bots/bots"

type BotViewInput = { assertActive?: ActiveViewGuard }

async function assertBotNameForSign(
  context: Pick<BotCommandContext, "client" | "assert">,
  machineId: string | undefined,
  botName: string,
): Promise<void> {
  if (!machineId || botName) return
  const requireSignMeta = await resolveColdProtectionRequired(context.client)
  context.assert()
  if (requireSignMeta) {
    throw new OwnerEgressDeniedError("OWNER_SIGN_META_UNAVAILABLE", "Missing bot profile metadata for signing")
  }
}

const remoteTeardownSecondary = (agentId: string) => ({
  field: "remoteTeardownOwnerAuth" as const,
  scope: "local_clones:teardown_remote" as const,
  payload: { type: "local_clones:teardown_remote", agentId },
})

const remoteTeardownSpec = (agentId: string): OwnerSignSpec => ({
  kind: "control",
  scope: "local_clones:teardown_remote",
  bodyField: "remoteTeardownOwnerAuth",
  payload: { type: "local_clones:teardown_remote", agentId },
})

export function useBots(options?: { refetchInterval?: number | false; enabled?: boolean }): UseQueryResult<BotsResourceResponse> & { bots: BotSummary[]; profilesPending: boolean } {
  const query = useQuery({ ...botsOptions(), ...options })
  const profiles = useCanonicalProfilesByUserId(query.data?.bots.map((bot) => bot.id) ?? [])
  const bots = useMemo(() => (query.data?.bots ?? []).map((bot) => {
    const profile = readCommunityProfile(profiles.get(bot.id), bot.id)
    return {
      ...bot,
      name: profile.name,
      ...(profile.discriminator ? { discriminator: profile.discriminator } : {}),
      description: profile.aboutMe,
      image: profile.avatar,
      avatarVersion: profile.avatarVersion,
      presence: profiles.get(bot.id)?.presence,
    }
  }), [profiles, query.data])
  const missingProfiles = query.data?.bots.some(bot => !profiles.get(bot.id)?.name) === true
  return { ...query, bots, profilesPending: missingProfiles }
}

export function useBotUsage(enabled = true): UseQueryResult<BotUsageResponse> {
  return useQuery({ ...botUsageOptions(), enabled })
}

type BotCommandContext = {
  client: ReturnType<typeof useQueryClient>
  registry: ReturnType<typeof useBotMutationOrigin>["registry"]
  resources: Query[]
  assert: () => void
  run: <T>(load: (options: ApiRequestOptions) => Promise<T>) => Promise<T>
  publishProfile: (patch: CommunityProfilePatch) => Promise<void>
  removeProfile: (id: string) => Promise<void>
}
const botSurfaceKeys = (id?: string) => [communityKeys.bots(), communityKeys.friends(), communityKeys.dms(), ...(id ? [communityKeys.profile(id)] : [])]

const allBotSurfaceKeys = () => botSurfaceKeys()
const botIdSurfaceKeys = ({ id }: { id: string }) => botSurfaceKeys(id)
const botAvatarSurfaceKeys = ({ botId }: { botId: string }) => botSurfaceKeys(botId)
const botAuditKeys = ({ id }: { id: string }) => [communityKeys.botAuditLog(id), communityKeys.botAuditPreview(id), communityKeys.botWakeTriggers(id)]
const botResetKeys = ({ id }: { id: string }) => [...botAuditKeys({ id }), communityKeys.bots()]
const botListKeys = () => [communityKeys.bots()]

function useBotCommand<TInput extends BotViewInput, TResult>(kind: string, execute: (input: TInput, context: BotCommandContext) => Promise<TResult>, keys: (input: TInput) => QueryKey[]) {
  const client = useQueryClient(), origin = useBotMutationOrigin()
  type Intent = { input: TInput; original: ReturnType<typeof origin.begin>["token"]; resources: Query[] }
  const native = useMutation<TResult, Error, Intent>({
    mutationKey: [...communityKeys.bots(), kind],
    scope: { id: "community-bot-command" },
    gcTime: 0,
    mutationFn: async ({ input, original, resources }) => {
      const assert = () => { origin.assert(original); input.assertActive?.() }
      assert()
      const snapshot = beginCommunityProfileSeed(origin.registry)
      const context: BotCommandContext = {
        client, registry: origin.registry, resources, assert,
        run: (load) => origin.runWith(original, load, { signal: input.assertActive?.signal, assertActive: assert }),
        publishProfile: async (patch) => { assert(); await writeCommunityProfilePatches([patch], origin.registry, { snapshot, command: true }) },
        removeProfile: async (id) => { assert(); if (origin.registry) await retireCommunityProfile(id, origin.registry) },
      }
      try {
        for (const resource of resources) if (client.getQueryCache().find({ queryKey: resource.queryKey, exact: true }) === resource) await client.cancelQueries({ queryKey: resource.queryKey, exact: true })
        assert()
        await origin.registry!.collections.profiles.preload()
        assert()
        const result = await execute(input, context)
        assert()
        return result
      } finally {
        try {
          origin.assert(original)
          for (const resource of resources) if (client.getQueryCache().find({ queryKey: resource.queryKey, exact: true }) === resource) void client.invalidateQueries({ queryKey: resource.queryKey, exact: true }).catch(() => undefined)
        } catch {}
      }
    },
  })
  const capture = useCallback((input: TInput): Intent => {
    input.assertActive?.()
    return { input, original: origin.begin().token, resources: [...new Set(keys(input).flatMap((queryKey) => client.getQueryCache().findAll({ queryKey })))] }
  }, [origin, client, keys])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.input.assertActive?.() }, [origin])
  return useNativeMutationFacade<TResult, Error, TInput, Intent, unknown>(native, capture, assertCurrent)
}

export type CreateBotMutationInput = BotViewInput & {
  name: string
  description?: string
  machineId: string
  runtime: string
  image?: string
  model?: string | null
  reasoningEffort?: ReasoningEffort | null
  allowRemoteMachines?: boolean
  greet?: boolean
  memoryMd?: string
}

export function invalidateBotSurfaces(client: ReturnType<typeof useQueryClient>, id?: string, originalResources?: Query[]) {
  const resources = originalResources ?? [...new Set(botSurfaceKeys(id).flatMap((queryKey) => client.getQueryCache().findAll({ queryKey })))]
  for (const resource of resources) if (client.getQueryCache().find({ queryKey: resource.queryKey, exact: true }) === resource) void client.invalidateQueries({ queryKey: resource.queryKey, exact: true }).catch(() => undefined)
}

export function useCreateBot() {
  return useBotCommand<CreateBotMutationInput, { bot: BotSummary; dmId?: string | null }>("create-command", async ({ assertActive: _assertActive, ...input }, context) => {
    const botId = `bot_${crypto.randomUUID().replace(/-/g, "")}`
    const trimmedName = input.name.trim()
    const trimmedDesc = input.description?.trim()
    const nextInput = {
      ...input,
      name: trimmedName,
      ...(input.description !== undefined ? { description: trimmedDesc ?? "" } : {}),
    }
    const spec = input.machineId.trim() && trimmedName
      ? {
        kind: "control" as const, scope: "bot:bind", machineId: input.machineId.trim(),
        payload: {
          type: "bot:added", botId, name: trimmedName,
          ...(trimmedDesc ? { description: trimmedDesc } : {}),
          ...(input.memoryMd ? { seedMemoryMd: input.memoryMd } : {}),
        },
        patchBody: { botId },
      }
      : null
    const data = await context.run((options) =>
      webSdk.bots.create<{ bot: BotSummary; dmId?: string | null }>(nextInput, withOwnerSign(options, spec)),
    )
    await context.publishProfile(botProfilePatch(data.bot))
    const key = communityKeys.bots()
    const resource = context.resources.find(
      (item) => context.client.getQueryCache().find({ queryKey: key, exact: true }) === item,
    )
    if (resource) {
      context.client.setQueryData<BotsResourceResponse>(key, (current) => {
        if (!current || current.bots.some((b) => b.id === data.bot.id)) return current
        const {
          name: _name, description: _description, image: _image, avatarVersion: _avatarVersion,
          presence: _presence, statusEmoji: _statusEmoji, statusText: _statusText,
          discriminator: _discriminator, ...botResource
        } = data.bot
        return {
          ...current,
          ...(current.ownedCount !== undefined ? { ownedCount: current.ownedCount + 1 } : {}),
          ...(current.activeCount !== undefined && data.bot.isActive !== false
            ? { activeCount: current.activeCount + 1 }
            : {}),
          bots: [...current.bots, botResource],
        }
      })
    }
    return data
  }, allBotSurfaceKeys)
}

export type SetBotActiveInput = BotViewInput & { id: string; active: boolean }
export type SetBotActiveResponse = { bot: Pick<BotSummary, "id" | "isActive">; changed: boolean }

export function useSetBotActive() {
  return useBotCommand<SetBotActiveInput, SetBotActiveResponse>("active-command", async ({ id, active }, context) => {
    const key = communityKeys.bots(), resource = context.resources.find((resource) => resource.queryHash === context.client.getQueryCache().find({ queryKey: key, exact: true })?.queryHash)
    const before = resource?.state.dataUpdateCount
    const cachedBot = await resolveBotForOwnerSign(context.client, id)
    context.assert()
    const profile = context.registry?.collections.profiles.get(id)
    const botName = (profile?.name ?? "").trim()
    const botDesc = profile?.aboutMe?.trim()
    if (active) await assertBotNameForSign(context, cachedBot?.machineId, botName)
    const spec: OwnerSignSpec | null = active && cachedBot?.machineId && botName
      ? {
        kind: "control", scope: "bot:bind", machineId: cachedBot.machineId,
        payload: { type: "bot:added", botId: id, name: botName, ...(botDesc ? { description: botDesc } : {}) },
      }
      : !active && cachedBot?.allowRemoteMachines === true
        ? remoteTeardownSpec(id)
        : null
    const data = await context.run((options) =>
      webSdk.bots.setActive<SetBotActiveResponse>(id, active, withOwnerSign(options, spec)),
    )
    context.assert()
    if (resource && context.client.getQueryCache().find({ queryKey: key, exact: true }) === resource && resource.state.dataUpdateCount === before) context.client.setQueryData<BotsResourceResponse>(key, (current) => {
      if (!current) return current
      const previous = current.bots.find((bot) => bot.id === data.bot.id)
      if (!previous || previous.isActive === data.bot.isActive) return current
      return { ...current, ...(current.activeCount !== undefined && previous.isActive !== undefined ? { activeCount: Math.max(0, current.activeCount + (data.bot.isActive ? 1 : -1)) } : {}), bots: current.bots.map((bot) => bot.id === data.bot.id ? { ...bot, isActive: data.bot.isActive } : bot) }
    })
    return data
  }, botIdSurfaceKeys)
}

export type UpdateBotInput = {
  id: string
  assertActive?: ActiveViewGuard
  name?: string
  description?: string
  image?: string | null
  // Explicit `null` clears a set model; `undefined` leaves it untouched.
  model?: string | null
  runtime?: string
  reasoningEffort?: ReasoningEffort | null
  allowRemoteMachines?: boolean
}
export type UpdateBotResponse = {
  bot: Pick<
    BotSummary,
    | "id"
    | "name"
    | "description"
    | "image"
    | "avatarVersion"
    | "runtime"
    | "modelName"
    | "reasoningEffort"
    | "runtimeConfigRevision"
    | "allowRemoteMachines"
  >
  applied?: boolean
  deliveryError?: boolean
  application?: "unchanged" | "next_turn" | "saved_not_applied"
}

export function useUpdateBot() {
  return useBotCommand<UpdateBotInput, UpdateBotResponse>("update-command", async ({ id, assertActive: _assertActive, ...input }, context) => {
    const key = communityKeys.bots()
    const cachedBot = await resolveBotForOwnerSign(context.client, id)
    context.assert()
    const profile = context.registry?.collections.profiles.get(id)
    const nextName = (input.name !== undefined ? input.name : (profile?.name ?? "")).trim()
    const hasDescriptionInput = input.description !== undefined
    const nextDesc = hasDescriptionInput ? input.description!.trim() : ""
    const profileChanged = input.name !== undefined || hasDescriptionInput
    if (profileChanged) await assertBotNameForSign(context, cachedBot?.machineId, nextName)
    const nextInput = {
      ...input,
      ...(input.name !== undefined ? { name: nextName } : {}),
      ...(hasDescriptionInput ? { description: nextDesc } : {}),
    }
    const teardownRemote = input.allowRemoteMachines === false
    const spec: OwnerSignSpec | null = profileChanged && cachedBot?.machineId && nextName
      ? {
        kind: "control", scope: "bot:bind", machineId: cachedBot.machineId,
        payload: {
          type: "bot:updated", botId: id, name: nextName,
          ...(hasDescriptionInput ? { description: nextDesc } : {}),
        },
        ...(teardownRemote ? { secondaryControl: remoteTeardownSecondary(id) } : {}),
      }
      : teardownRemote
        ? remoteTeardownSpec(id)
        : null
    const data = await context.run((options) =>
      webSdk.bots.update<UpdateBotResponse>(id, nextInput, withOwnerSign(options, spec)),
    )
    await context.publishProfile(botProfilePatch(data.bot))
    const resource = context.resources.find(
      (item) => context.client.getQueryCache().find({ queryKey: key, exact: true }) === item,
    )
    context.assert()
    if (resource) context.client.setQueryData<BotsResourceResponse>(key, current => current && ({
      ...current,
      bots: current.bots.map(bot => {
        const saved = data.bot
        if (bot.id !== id || saved.id !== id) return bot
        const nextRemote = saved.allowRemoteMachines !== undefined ? { allowRemoteMachines: saved.allowRemoteMachines } : {}
        const nextBackfill = profileChanged ? { needsProfileOwnerAuthBackfill: false } : {}
        if (bot.runtimeConfigRevision >= saved.runtimeConfigRevision) {
          return saved.allowRemoteMachines !== undefined || profileChanged
            ? { ...bot, ...nextRemote, ...nextBackfill }
            : bot
        }
        const changed = bot.runtime !== saved.runtime || bot.modelName !== saved.modelName
        const prior = currentModelObservation(bot, bot.modelObservation)
        const effortOnly = !changed && saved.runtimeConfigRevision === bot.runtimeConfigRevision + 1
        const keep = effortOnly && prior
        return {
          ...bot,
          ...nextRemote,
          ...nextBackfill,
          runtime: saved.runtime,
          modelName: saved.modelName,
          reasoningEffort: saved.reasoningEffort,
          runtimeConfigRevision: saved.runtimeConfigRevision,
          modelPending: !effortOnly || bot.modelPending || (bot.modelObservation !== undefined && !prior),
          modelObservation: keep ? { ...prior, validThroughRevision: saved.runtimeConfigRevision } : undefined,
        }
      }),
    }))
    return data
  }, botIdSurfaceKeys)
}

type BotIdInput = BotViewInput & { id: string }
const botIdInput = (input: string | BotIdInput) => typeof input === "string" ? { id: input } : input
function useBotIdFacade<TResult>(native: ReturnType<typeof useBotCommand<BotIdInput, TResult>>) {
  type Input = string | BotIdInput
  const qualify = useCallback((input: Input, callbacks?: MutateOptions<TResult, Error, Input, unknown>): MutateOptions<TResult, Error, BotIdInput, unknown> | undefined => callbacks && ({
    onSuccess: (data, _intent, result, context) => callbacks.onSuccess?.(data, input, result, context),
    onError: (error, _intent, result, context) => callbacks.onError?.(error, input, result, context),
    onSettled: (data, error, _intent, result, context) => callbacks.onSettled?.(data, error, input, result, context),
  }), [])
  const nativeMutate = native.mutate, nativeMutateAsync = native.mutateAsync
  const mutate = useCallback((input: Input, callbacks?: MutateOptions<TResult, Error, Input, unknown>) => nativeMutate(botIdInput(input), qualify(input, callbacks)), [nativeMutate, qualify])
  const mutateAsync = useCallback((input: Input, callbacks?: MutateOptions<TResult, Error, Input, unknown>) => nativeMutateAsync(botIdInput(input), qualify(input, callbacks)), [nativeMutateAsync, qualify])
  return { ...native, mutate, mutateAsync }
}
export function useDeleteBot() {
  const native = useBotCommand<BotIdInput, void>(
    "delete-command",
    async ({ id }, context) => {
      const cached = await resolveBotForOwnerSign(context.client, id)
      context.assert()
      const spec: OwnerSignSpec = {
        kind: "control", scope: "bot:delete",
        ...(cached?.machineId ? { machineId: cached.machineId } : {}),
        payload: { type: "bot:delete", botId: id },
        ...(cached?.allowRemoteMachines === true ? { secondaryControl: remoteTeardownSecondary(id) } : {}),
      }
      await context.run((options) => webSdk.bots.delete(id, withOwnerSign(options, spec)))
      await context.removeProfile(id)
    },
    botIdSurfaceKeys,
  )
  return useBotIdFacade<void>(native)
}

export type ResetBotSessionResult = { ok: true }
export function useResetBotSession() {
  const native = useBotCommand<BotIdInput, ResetBotSessionResult>(
    "reset-command",
    ({ id }, context) => context.run((options) => webSdk.bots.resetSession(id, options)),
    botResetKeys,
  )
  return useBotIdFacade<ResetBotSessionResult>(native)
}

export type ResetMachineAgentsResult = { dispatched: number }
export function useResetMachineAgents() {
  const native = useBotCommand<BotIdInput, ResetMachineAgentsResult>(
    "machine-reset-command",
    ({ id }, context) => context.run((options) => webSdk.machines.resetAgents(id, options)),
    botListKeys,
  )
  return useBotIdFacade<ResetMachineAgentsResult>(native)
}

export type UploadBotAvatarArgs = BotViewInput & { botId: string; file: File }
export type UploadBotAvatarResult = { url: string; avatarVersion: number }
export function useUploadBotAvatar() {
  return useBotCommand<UploadBotAvatarArgs, UploadBotAvatarResult>("avatar-command", async ({ botId, file }, context) => {
    const body = new FormData()
    body.append("file", file)
    const data = await context.run((options) => webSdk.bots.uploadAvatar(botId, body, options))
    await context.publishProfile({ id: botId, avatar: { avatar: data.url, avatarVersion: data.avatarVersion } })
    return data
  }, botAvatarSurfaceKeys)
}
