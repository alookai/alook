import { and, eq, exists } from "drizzle-orm"
import { nanoid } from "nanoid"
import type { Database } from "../.."
import { communityBotCreationRequest as requests } from "../../bot-creation-schema"
import { communityMachine } from "../../community-machine-schema"
import {
  BotCreationError,
  BotCreationPayloadSchema,
  resolveBotCreationConfiguration,
  type BotCreationItem,
  type BotCreationPayload,
  type BotCreationProposal,
  type BotCreationSubmit,
} from "../../../community/bot-creation"
import { assertValidBotCreationTransition, canTransitionBotCreation } from "../../../community/state-machines"
import type { OwnerAuthEnvelope } from "../../../contracts/owner-auth-contract"
import { computeDiscriminator } from "../../../lib/discriminator"
import { getBotCapacitySummary } from "../product-plan"
import { withUniqueDiscriminator } from "../user"
import { buildBotCreationStatements, getMachineForOwner, isBotEntitlementLimitError } from "./bot"
import {
  assertApprovalActors,
  buildValidActorsExists,
  createOwnerApprovalOps,
  liveMessageExists,
} from "./owner-approval-kernel"

export { BotCreationError } from "../../../community/bot-creation"

export function projectCreationRequest(row: typeof requests.$inferSelect): BotCreationPayload {
  return BotCreationPayloadSchema.parse({
    requestId: row.id, status: row.status, requesterId: row.requesterId, ownerUserId: row.ownerId,
    createdAt: row.createdAt, resolvedAt: row.resolvedAt, bots: row.bots,
  })
}

const ops = createOwnerApprovalOps({
  table: requests,
  entity: "bot_creation",
  allowOwnerAsRequester: true,
  notFoundMessage: "Creation request not found",
  ErrorClass: BotCreationError,
  project: projectCreationRequest,
})

export const getCreationRequest = ops.get
export const hydrateCreationRequestsForDmMessages = ops.hydrate

export async function validateBotConfigurations(
  db: Database,
  ownerId: string,
  bots: readonly Pick<BotCreationProposal, "machineId" | "backendId" | "model" | "reasoningEffort">[],
) {
  const machines = new Map<string, Awaited<ReturnType<typeof getMachineForOwner>>>()
  const resolved = []
  for (const [index, bot] of bots.entries()) {
    const details = { itemIndex: index + 1 }
    if (!machines.has(bot.machineId)) machines.set(bot.machineId, await getMachineForOwner(db, bot.machineId, ownerId))
    const machine = machines.get(bot.machineId)
    if (!machine) throw new BotCreationError("MACHINE_NOT_FOUND", "machine not found", 404, details)
    const runtime = machine.availableRuntimes.find((candidate) => candidate.id === bot.backendId)
    let effort
    try { effort = resolveBotCreationConfiguration(machine, runtime, bot) }
    catch (error) {
      if (error instanceof BotCreationError) error.details = { ...error.details, ...details }
      throw error
    }
    resolved.push({ machine, reasoningEffort: effort.canonicalEffort })
  }
  return resolved
}

async function assertCapacity(db: Database, ownerId: string, required: number) {
  const capacity = await getBotCapacitySummary(db, ownerId)
  const available = Math.max(0, capacity.limit - capacity.ownedCount)
  if (available < required) {
    throw new BotCreationError("BOT_LIMIT_REACHED", "Not enough bot slots for this request", 409, {
      required, available, plan: capacity.plan.id, limit: capacity.limit,
      ownedCount: capacity.ownedCount, activeCount: capacity.activeCount,
    })
  }
}

export function submitCreationRequest(
  db: Database,
  ownerId: string,
  requesterId: string,
  input: BotCreationSubmit,
) {
  return ops.submit(db, {
    ownerId, requesterId, requestId: input.requestId, targetChannelId: input.targetChannelId,
    targetMode: "dm_or_thread", messageType: "bot_creation_request", clientNoncePrefix: "bot-creation",
    authorKind: "bot",
    prepare: async () => {
      await assertCapacity(db, ownerId, input.bots.length)
      const configured = await validateBotConfigurations(db, ownerId, input.bots)
      return input.bots.map((bot, index): BotCreationItem => ({
        ...bot, itemId: nanoid(), description: bot.description ?? "", model: bot.model ?? null,
        reasoningEffort: configured[index]!.reasoningEffort,
        machineName: configured[index]!.machine.displayName, createdBot: null,
      }))
    },
    buildRow: (base, bots) => ({ ...base, bots }),
    summarize: (bots) => `Request to create ${bots.length} bot${bots.length === 1 ? "" : "s"}`,
  })
}

export async function decideCreationRequest(
  db: Database,
  ownerId: string,
  requestId: string,
  decision: "approve" | "decline",
  options?: { profileOwnerAuthByBotId?: Readonly<Record<string, OwnerAuthEnvelope>> },
) {
  if (decision === "decline") return ops.decline(db, ownerId, requestId)
  const row = await ops.get(db, requestId, { ownerId })
  if (!row) throw new BotCreationError("REQUEST_NOT_FOUND", "Creation request not found", 404)
  if (!canTransitionBotCreation(row.status, "approved")) return { row, changed: false }
  assertValidBotCreationTransition("pending", "approved")

  const now = new Date().toISOString()
  await assertApprovalActors(db, ownerId, row.requesterId, {
    allowOwnerAsRequester: true,
    ErrorClass: BotCreationError,
  })
  await assertCapacity(db, ownerId, row.bots.length)
  const configured = await validateBotConfigurations(db, ownerId, row.bots)
  const decisionNonce = nanoid()
  const ids = row.bots.map((item) => item.itemId)
  const initialSalt = computeDiscriminator(requestId)
  const { validOwner, validRequester } = buildValidActorsExists(db, ownerId, row.requesterId, true)
  const claimWhere = and(
    eq(requests.id, requestId), eq(requests.ownerId, ownerId), eq(requests.status, "pending"),
    liveMessageExists(db, row.messageId), validOwner, validRequester,
  )
  const claimed = ops.approvedGuard(db, ownerId, requestId, decisionNonce)

  try {
    return await withUniqueDiscriminator(db, { id: requestId, name: "bot creation request" }, async (salt) => {
      const bots: BotCreationItem[] = row.bots.map((item, index) => ({
        ...item,
        reasoningEffort: configured[index]!.reasoningEffort,
        machineName: configured[index]!.machine.displayName,
        createdBot: {
          id: ids[index]!, name: item.name, image: null, avatarVersion: 0,
          discriminator:
            salt === initialSalt
              ? computeDiscriminator(ids[index]!)
              : computeDiscriminator(`${ids[index]}:${salt}`, salt.length),
        },
      }))
      const claim = db
        .update(requests)
        .set({ status: "approved", bots, resolvedAt: now, decisionNonce })
        .where(claimWhere)
        .returning({ id: requests.id })
      const statements = bots.flatMap((item) => {
        const ownedMachine = exists(
          db.select({ id: communityMachine.id }).from(communityMachine).where(
            and(
              eq(communityMachine.id, item.machineId),
              eq(communityMachine.userId, ownerId),
              eq(communityMachine.status, "online"),
            ),
          ),
        )
        const profileOwnerAuth = options?.profileOwnerAuthByBotId?.[item.createdBot!.id]
        return buildBotCreationStatements(
          db,
          {
            ownerId, name: item.name, description: item.description, machineId: item.machineId,
            runtime: item.backendId, modelName: item.model, reasoningEffort: item.reasoningEffort,
            ...(profileOwnerAuth ? { profileOwnerAuth } : {}),
          },
          { botId: item.createdBot!.id, discriminator: item.createdBot!.discriminator, nowIso: now },
          and(claimed, ownedMachine),
        )
      })
      const results = await db.batch([claim, ...statements] as never)
      const latest = await ops.get(db, requestId, { ownerId })
      if (!latest) throw new BotCreationError("REQUEST_NOT_FOUND", "Creation request not found", 404)
      return { row: latest, changed: (results[0] as Array<{ id: string }>).length > 0 }
    })
  } catch (error) {
    const winner = await ops.get(db, requestId, { ownerId })
    if (winner?.status !== "pending" && winner) return { row: winner, changed: false }
    if (isBotEntitlementLimitError(error)) await assertCapacity(db, ownerId, row.bots.length)
    await validateBotConfigurations(db, ownerId, row.bots)
    throw error
  }
}
