import {
  formatHandle,
  makeRuntimeConfig,
  queries,
  releaseVersionGte,
  resolveModelConfig,
  SELF_UPDATE_MIN_DAEMON_VERSION,
} from "@alook/shared"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import {
  pushBatchResetToMachine,
  pushMachineRefresh,
  pushMachineStop,
  pushMachineUpdate,
} from "../../services/bot-push"
import { getDb, getPrimaryDb } from "../../services/db"
import { generateApiId } from "../../services/member-dto"
import type { AppEnv } from "../../types"

export const machineControlRoutes = new Hono<AppEnv>()
  .post("/:id/reconnect", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const id = c.req.param("id")
    if (!id) return c.json({ error: "machine id is required" }, 400)
    const db = getPrimaryDb(c.env.DB)

    try {
      const token = await queries.communityMachine.createReconnectPairingToken(db, human.userId, id)
      return c.json({ tokenId: token.tokenId, expiresAt: token.expiresAt }, 200)
    } catch (err) {
      if (err instanceof queries.productPlan.MachineLimitReachedError) {
        return c.json({ error: "MACHINE_LIMIT_REACHED", machineCapacity: err.capacity }, 409)
      }
      if (err instanceof queries.productPlan.ProductEntitlementUnavailableError) {
        return c.json({ error: "MACHINE_LIMIT_UNAVAILABLE" }, 503)
      }
      if (err instanceof Error && /not owned by user/.test(err.message)) {
        return c.json({ error: "machine not found" }, 404)
      }
      throw err
    }
  })
  .post("/:id/refresh", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const machineId = c.req.param("id")
    if (!machineId) return c.json({ error: "machine id is required" }, 400)
    const machine = await queries.communityMachine.getMachineByIdForUser(
      getDb(c.env.DB),
      human.userId,
      machineId,
    )
    if (!machine) return c.json({ error: "machine not found" }, 404)
    if (machine.status !== "online") return c.json({ error: "machine is offline" }, 409)
    const result = await pushMachineRefresh(c.env, machineId)
    if (result.deliveryError) {
      return c.json({ error: "could not deliver the daemon refresh command" }, 503)
    }
    if (result.sent === 0) {
      return result.unsupported > 0
        ? c.json({ error: "update this daemon before remote Refresh is available" }, 409)
        : c.json({ error: "machine is offline" }, 409)
    }
    return c.json({ dispatched: true }, 200)
  })
  .post("/:id/reset-agents", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const machineId = c.req.param("id")
    if (!machineId) return c.json({ error: "machine id is required" }, 400)
    const db = getDb(c.env.DB)

    const machine = await queries.communityMachine.getMachineByIdForUser(
      db,
      human.userId,
      machineId,
    )
    if (!machine) return c.json({ error: "machine not found" }, 404)

    const bots = await queries.communityBot.listBotsForMachine(db, machineId)
    if (bots.length === 0) {
      return c.json({ dispatched: 0 }, 200)
    }

    const resets = bots.map((bot) => ({
      agentId: bot.id,
      config: makeRuntimeConfig({
        runtime: bot.runtime,
        model: resolveModelConfig(bot.modelName),
        reasoningEffort: bot.reasoningEffort ?? undefined,
        runtimeConfigRevision: bot.runtimeConfigRevision,
        agentName: bot.name,
        agentHandle: `@${formatHandle(bot.name, bot.discriminator)}`,
      }),
      launchId: generateApiId(),
    }))

    const { sent } = await pushBatchResetToMachine(c.env, machineId, resets)
    if (sent === 0) {
      return c.json(
        { error: "machine is offline — bring its daemon online before resetting" },
        409,
      )
    }
    return c.json({ dispatched: resets.length }, 200)
  })
  .post("/:id/stop", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const machineId = c.req.param("id")
    if (!machineId) return c.json({ error: "machine id is required" }, 400)
    const machine = await queries.communityMachine.getMachineByIdForUser(
      getDb(c.env.DB),
      human.userId,
      machineId,
    )
    if (!machine) return c.json({ error: "machine not found" }, 404)
    if (machine.status !== "online") return c.json({ error: "machine is offline" }, 409)

    const result = await pushMachineStop(c.env, machineId)
    if (result.deliveryError) {
      return c.json({ error: "could not deliver the daemon stop command" }, 503)
    }
    if (result.sent === 0) {
      return result.unsupported > 0
        ? c.json({ error: "update this daemon before remote Stop is available" }, 409)
        : c.json({ error: "machine is offline" }, 409)
    }
    return c.json({ dispatched: true }, 200)
  })
  .post("/:id/update", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const machineId = c.req.param("id")
    if (!machineId) return c.json({ error: "machine id is required" }, 400)
    const db = getDb(c.env.DB)

    const machine = await queries.communityMachine.getMachineByIdForUser(
      db,
      human.userId,
      machineId,
    )
    if (!machine) return c.json({ error: "machine not found" }, 404)
    if (machine.status !== "online") {
      return c.json(
        { error: "machine is offline — bring its daemon online before updating" },
        409,
      )
    }
    if (!releaseVersionGte(machine.daemonVersion, SELF_UPDATE_MIN_DAEMON_VERSION)) {
      return c.json(
        { error: "daemon must be updated manually before remote updates are available" },
        409,
      )
    }

    const result = await pushMachineUpdate(c.env, machineId)
    if (result.deliveryError) {
      return c.json({ error: "could not deliver the daemon update" }, 503)
    }
    if (result.sent === 0) {
      return c.json(
        { error: "machine is offline — bring its daemon online before updating" },
        409,
      )
    }
    return c.json({ dispatched: true }, 200)
  })
