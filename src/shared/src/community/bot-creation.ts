import { z } from "zod"
import { CommunityResourceProfileSchema } from "./profile-resource"
import { formatReasoningEffortLabel, resolveReasoningEffort } from "./bot-reasoning-effort"
import { requiresExplicitModel, validateRuntimeModelFormat } from "./bot-model"
import type { CommunityMachineRuntime } from "../schemas"
import { CommunityBotCreateRequestSchema } from "../schemas"
import { OwnerAuthEnvelopeSchema } from "../contracts/owner-auth-contract"

export const BOT_CREATION_MAX_ITEMS = 20
export const BOT_CREATION_BODY_MAX_BYTES = 131072

const BotCreationBaseShape = CommunityBotCreateRequestSchema.omit({
  runtime: true,
  image: true,
  greet: true,
  allowRemoteMachines: true,
  memoryMd: true,
  botId: true,
  ownerAuth: true,
}).shape

export const BotCreationCliInputSchema = z.strictObject({
  ...BotCreationBaseShape,
  backendId: z.string().min(1).max(64),
})

export const BotCreationProposalSchema = z.strictObject({
  ...BotCreationBaseShape,
  backendId: z.string().min(1).max(64),
  reason: z.string().trim().min(1).max(1000),
})

export const BotCreationSubmitSchema = z.strictObject({
  requestId: z.string().min(1).max(128),
  bots: z.array(BotCreationProposalSchema).min(1).max(BOT_CREATION_MAX_ITEMS),
  targetChannelId: z.string().min(1).max(128).optional(),
})

export const BotCreationIdentitySchema = CommunityResourceProfileSchema.pick({
  id: true, name: true, discriminator: true, avatarVersion: true,
}).extend({ image: CommunityResourceProfileSchema.shape.avatar })

export const BotCreationItemSchema = BotCreationProposalSchema.extend({
  itemId: z.string(),
  description: z.string(),
  model: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
  machineName: z.string(),
  createdBot: BotCreationIdentitySchema.nullable(),
})

export const BotCreationPayloadSchema = z.strictObject({
  requestId: z.string(),
  status: z.enum(["pending", "approved", "declined"]),
  requesterId: z.string(),
  ownerUserId: z.string(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
  bots: z.array(BotCreationItemSchema).min(1).max(BOT_CREATION_MAX_ITEMS),
})

export const BotCreationDecisionSchema = z.strictObject({
  decision: z.enum(["approve", "decline"]),
  ownerAuth: OwnerAuthEnvelopeSchema.optional(),
  ownerAuthByBotId: z
    .record(z.string().min(1).max(128), OwnerAuthEnvelopeSchema)
    .refine((map) => Object.keys(map).length <= BOT_CREATION_MAX_ITEMS, {
      error: `ownerAuthByBotId supports at most ${BOT_CREATION_MAX_ITEMS} entries`,
    })
    .optional(),
})
export type BotCreationProposal = z.infer<typeof BotCreationProposalSchema>
export type BotCreationSubmit = z.infer<typeof BotCreationSubmitSchema>
export type BotCreationItem = z.infer<typeof BotCreationItemSchema>
export type BotCreationPayload = z.infer<typeof BotCreationPayloadSchema>

export class BotCreationError extends Error {
  constructor(public code: string, message: string, public status = 400, public details: Record<string, unknown> = {}) { super(message) }
}

export function resolveBotCreationConfiguration(machine: { id: string; status: string }, runtime: CommunityMachineRuntime | undefined, bot: Pick<BotCreationProposal, "backendId" | "model" | "reasoningEffort">) {
  if (machine.status !== "online") throw new BotCreationError("MACHINE_OFFLINE", "Target machine is offline", 409, { machineId: machine.id })
  if (bot.backendId === "codex") throw new BotCreationError("BACKEND_RETIRED", "Choose Codex App or Codex CLI before creating a bot")
  if (!runtime) throw new BotCreationError("BACKEND_NOT_FOUND", "This AI agent isn't available on that machine.")
  if (runtime.status === "unhealthy") throw new BotCreationError("BACKEND_UNHEALTHY", "This AI agent isn't available on that machine right now.")
  if (requiresExplicitModel(bot.backendId) && !bot.model?.trim()) throw new BotCreationError("MODEL_REQUIRED", "Choose a model before saving")
  const formatError = validateRuntimeModelFormat(bot.backendId, bot.model, runtime.reasoning?.models.map((item) => item.id))
  if (formatError) throw new BotCreationError("INVALID_MODEL_FORMAT", formatError)
  const effort = resolveReasoningEffort(runtime, bot.model ?? null, bot.reasoningEffort ?? null)
  if (!effort.supported) {
    const effortName = formatReasoningEffortLabel(bot.reasoningEffort ?? "")
    throw new BotCreationError(
      "INVALID_REASONING_EFFORT",
      `This AI model doesn't support the "${effortName}" thinking effort. Pick another option.`,
      400,
      { allowedValues: effort.options.map((option) => option.value) },
    )
  }
  return effort
}
