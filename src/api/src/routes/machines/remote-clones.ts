import {
  E2eeEnvelopeSchema,
  extractMachineE2eePubKey,
  formatHandle,
  isSamePhysicalHost,
  isValidLocalMachineId,
  readBoundedJsonRequest,
  REMOTE_REQUEST_ID_RE,
  REMOTE_TUNNEL_MAX_BYTES,
  REMOTE_TUNNEL_TIMEOUT_MS,
  sameHostForbiddenBody,
  WORK_THREAD_HEADER,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { z } from "zod"
import { requireCommunityActor, requireDaemonAuth } from "../../middleware/auth"
import { recordAnalyticsEvent } from "../../services/analytics"
import { getPrimaryDb } from "../../services/db"
import { wsDoFetch } from "../../services/ws-do-client"
import type { AppEnv } from "../../types"

const TunnelBodySchema = z.object({
  requestId: z.string().regex(REMOTE_REQUEST_ID_RE),
  envelope: E2eeEnvelopeSchema,
})

function jsonError(
  c: Context<AppEnv>,
  status: 400 | 403 | 404 | 409 | 413 | 502 | 503 | 504,
  error: string,
  code: string,
  hint?: string,
) {
  return c.json({ error, code, ...(hint ? { hint } : {}) }, status)
}

async function relayEncryptedTunnel(
  c: Context<AppEnv>,
  input: {
    ownerUserId: string
    sourceMachineId: string
    targetId: string
    agentId: string
    mainBot?: { botId: string; handle: string; name: string; authorizedAt: number; ownerHandle?: string }
  },
) {
  if (!isValidLocalMachineId(input.targetId)) {
    return jsonError(c, 400, "invalid machine id", "INVALID_MACHINE_ID")
  }
  if (input.targetId === input.sourceMachineId) {
    return jsonError(c, 400, "cannot tunnel to bot's own machine", "SELF_MACHINE_FORBIDDEN")
  }
  const read = await readBoundedJsonRequest(c.req.raw, REMOTE_TUNNEL_MAX_BYTES)
  if (!read.ok) {
    return read.reason === "oversized"
      ? jsonError(c, 413, "request body too large", "PAYLOAD_TOO_LARGE")
      : jsonError(c, 400, "invalid JSON payload", "INVALID_JSON")
  }
  const parsed = TunnelBodySchema.safeParse(read.value)
  if (!parsed.success) {
    return jsonError(c, 400, "invalid tunnel payload", "INVALID_TUNNEL")
  }

  const db = getPrimaryDb(c.env.DB)
  const [target, source] = await Promise.all([
    queries.communityMachine.getMachineByIdForUser(db, input.ownerUserId, input.targetId),
    queries.communityMachine.getMachineByIdForUser(db, input.ownerUserId, input.sourceMachineId),
  ])
  if (!target) {
    return jsonError(c, 404, "machine not found", "MACHINE_NOT_FOUND")
  }
  if (isSamePhysicalHost(source, target)) {
    return c.json(sameHostForbiddenBody(), 400)
  }
  if (target.status !== "online") {
    return jsonError(c, 503, "target machine is offline", "MACHINE_OFFLINE")
  }
  const sourcePubKey = extractMachineE2eePubKey(source?.metadata)
  if (!sourcePubKey) {
    return jsonError(c, 409, "source machine E2EE key unavailable", "E2EE_KEY_UNAVAILABLE")
  }

  const frame = {
    type: "machine:tunnel_req" as const,
    requestId: parsed.data.requestId,
    kind: "rpc" as const,
    agentId: input.agentId,
    sourceMachineId: input.sourceMachineId,
    sourcePubKey,
    envelope: parsed.data.envelope,
    ...(input.mainBot ? { mainBot: input.mainBot } : {}),
  }
  try {
    const res = await wsDoFetch(
      c.env,
      `/community-machine/by-id/${encodeURIComponent(input.targetId)}/tunnel`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(frame),
        signal: AbortSignal.timeout(REMOTE_TUNNEL_TIMEOUT_MS + 4_000),
      },
      { label: "remote-computer-tunnel", type: "rpc" },
    )
    if (res.status !== 200 && (res.status < 400 || res.status > 599)) {
      void res.body?.cancel()
      return jsonError(c, 502, "remote tunnel returned invalid status", "INVALID_UPSTREAM_RESPONSE")
    }
    const text = await res.text().catch(() => "")
    try {
      const body = text.length > 0 ? JSON.parse(text) : {}
      if (res.status === 200) {
        recordAnalyticsEvent(c.env, { kind: "feature", name: "feature.use", surface: "remote_computer", target: "cross_machine" })
      }
      return c.json(body, res.status as 200)
    } catch {
      return jsonError(c, 502, "remote tunnel returned invalid response", "INVALID_UPSTREAM_RESPONSE")
    }
  } catch (err) {
    const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")
    return jsonError(
      c,
      timeout ? 504 : 503,
      timeout ? "remote tunnel timed out" : "remote tunnel unavailable",
      timeout ? "RPC_TIMEOUT" : "RPC_UNAVAILABLE",
    )
  }
}

export const machineRemoteClonesRoutes = new Hono<AppEnv>()
  .post("/:id/local-clones/tunnel", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind !== "bot" || actor.delegatedByUserId) {
      return jsonError(c, 403, "forbidden: bot actor required", "BOT_ACTOR_REQUIRED")
    }
    if (!actor.isActive) {
      return jsonError(c, 403, "forbidden: bot is inactive", "BOT_INACTIVE")
    }
    const targetId = c.req.param("id")?.trim() ?? ""
    if (!isValidLocalMachineId(targetId)) {
      return jsonError(c, 400, "invalid machine id", "INVALID_MACHINE_ID")
    }
    if (targetId === actor.machineId) {
      return jsonError(c, 400, "cannot tunnel to bot's own machine", "SELF_MACHINE_FORBIDDEN")
    }
    const db = getPrimaryDb(c.env.DB)
    const [bot, owner] = await Promise.all([
      queries.communityBot.getBotOwnedBy(db, actor.userId, actor.ownerUserId),
      queries.user.getUserPublic(db, actor.ownerUserId),
    ])
    if (!bot || !bot.isActive) {
      return jsonError(c, 403, "bot not found or inactive", "BOT_NOT_FOUND")
    }
    if (!bot.allowRemoteMachines) {
      return jsonError(
        c,
        403,
        "remote machine access is disabled for this bot",
        "REMOTE_MACHINES_DISABLED",
      )
    }
    return relayEncryptedTunnel(c, {
      ownerUserId: actor.ownerUserId,
      sourceMachineId: actor.machineId,
      targetId,
      agentId: bot.id,
      mainBot: {
        botId: bot.id,
        handle: formatHandle(bot.name, bot.discriminator),
        name: bot.name,
        authorizedAt: Date.now(),
        ...(owner ? { ownerHandle: formatHandle(owner.name, owner.discriminator) } : {}),
      },
    })
  })
  .post("/:id/work-tunnel", requireDaemonAuth(), async (c) => {
    const daemon = c.get("daemonAuth")!
    const workThreadId = c.req.header(WORK_THREAD_HEADER)?.trim() ?? ""
    if (!workThreadId) {
      return jsonError(c, 400, "missing X-Work-Thread-Id header", "INVALID_WORK_THREAD")
    }
    const db = getPrimaryDb(c.env.DB)
    const thread = await queries.communityWorkThread.getWorkThreadByChannelId(db, workThreadId)
    if (!thread || thread.ownerUserId !== daemon.userId || thread.machineId !== daemon.machineId) {
      return jsonError(c, 404, "work thread not found", "WORK_THREAD_NOT_FOUND")
    }
    return relayEncryptedTunnel(c, {
      ownerUserId: daemon.userId,
      sourceMachineId: daemon.machineId,
      targetId: c.req.param("id")?.trim() ?? "",
      agentId: `work:${workThreadId}`,
    })
  })
