import { withAuth } from "@/lib/middleware/auth-policy"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { getPrimaryDb } from "@/lib/db"
import { projectMachineBackends } from "@/lib/community/machine-options.server"
import { NextRequest, NextResponse } from "next/server"
import { getCloudflareContext } from "@opennextjs/cloudflare"
import { flattenError } from "zod"
import { queries, WS_EVENTS, CommunityMachineIdentityPatchSchema } from "@ameyateams/shared"
import type { CommunityWsEvent } from "@ameyateams/shared"
import { getDb } from "@/lib/db"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { broadcastToUserSafe, fanOutToServerMembers } from "@/lib/community/fanout"
import { forceCloseCommunityMachinesByDoNames } from "@/lib/community/machine-disconnect"
import { scheduleCommunityMediaCleanup } from "@/lib/community/community-media-cleanup"
import { buildBotAvatarKey, isOwnedBotAvatarObjectKey } from "@/lib/community/storage"

export const DELETE = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const db = getDb(ctx.env.DB)
  const id = ctx.params?.id as string
  if (!id) return writeError("machine id is required", 400)

  // Scope-first lookup — cross-user returns 404, never 403.
  const machine = await queries.communityMachine.getMachineByIdForUser(db, ctx.userId, id)
  if (!machine) return writeError("machine not found", 404)

  // Bot preflight — communityBotBinding has ON DELETE RESTRICT, so a raw
  // delete would error if bots exist. Surface UX-side: 409 with the bot list,
  // require `{ cascade: true }` to actually delete.
  const bots = await queries.communityBot.listBotsBoundToMachine(db, id, ctx.userId)
  let cascade = false
  try {
    const body = (await req.clone().json().catch(() => null)) as { cascade?: boolean } | null
    if (body?.cascade === true) cascade = true
  } catch {
    // no body — fine, cascade stays false
  }
  if (bots.length > 0 && !cascade) {
    return writeJSON({ error: "MACHINE_HAS_BOTS", bots }, 409)
  }

  let executionContext: ExecutionContext | null = null
  if (bots.length > 0) {
    try {
      ({ ctx: executionContext } = await getCloudflareContext({ async: true }))
    } catch {
      return writeError("internal error", 500)
    }
  }

  // Soft-delete every bot bound to this machine (bots page cascade). Snapshot
  // each bot's server memberships BEFORE the delete removes them, so we can
  // fan out MEMBER_LEAVE per (server, botId) after each delete commits.
  const avatarKeys: string[] = []
  try {
    for (const bot of bots) {
      const before = await queries.communityBot.getBotOwnedBy(db, bot.id, ctx.userId)
      if (!before) continue
      const priorMemberships =
        await queries.communityBot.listBotServerMemberships(db, bot.id, ctx.userId)
      const deleted = await queries.communityBot.softDeleteBot(db, bot.id, ctx.userId)
      if (!deleted) continue
      if (
        before.avatarObjectKey
        && isOwnedBotAvatarObjectKey(before.avatarObjectKey, bot.id)
      ) {
        avatarKeys.push(before.avatarObjectKey)
      }
      avatarKeys.push(buildBotAvatarKey(bot.id))
      for (const serverId of priorMemberships) {
        void fanOutToServerMembers(serverId, {
          type: WS_EVENTS.MEMBER_LEAVE,
          serverId,
          userId: bot.id,
        })
      }
    }
  } finally {
    if (executionContext && avatarKeys.length > 0) {
      scheduleCommunityMediaCleanup(ctx.env.COMMUNITY_MEDIA, executionContext, {
        keys: avatarKeys,
        warning: {
          event: "community_bot_avatar_cleanup_failed",
          fields: { machineId: id, phase: "machine_cascade" },
        },
      })
    }
  }

  // 1. Revoke every active daemon credential for this machine (idempotent).
  //    Returns the DO-name suffixes so we can hit each live WS in step 2.
  const { doNames } = await queries.communityMachine.revokeCredentialsForMachine(
    db,
    ctx.userId,
    id
  )

  // Also revoke any live `crk_` for this machine — a reconnect rotates `cmk_`
  // but keeps machine.id stable; without this, stale runner keys would outlive
  // the credential that authorized them.
  await queries.communityMachine.revokeRunnerKeysForMachine(db, id)

  // 2. Force-close every live WS Durable Object for those credentials.
  //    The DO is keyed by `sha256(bearer).slice(0,32)`, so a machine that
  //    rotated credentials has one DO per historical bearer.
  await forceCloseCommunityMachinesByDoNames(ctx.env, doNames)

  // 3. Delete the row. Credential + runner-key rows cascade.
  await queries.communityMachine.deleteMachineForUser(db, ctx.userId, id)

  // 4. Tell the owner's other tabs the machine is gone.
  const event: CommunityWsEvent = { type: WS_EVENTS.MACHINE_REMOVED, machineId: id }
  void broadcastToUserSafe(ctx.userId, event)

  return new NextResponse(null, { status: 204 })
})

export const PATCH = withAuth(humanAuthPolicy, async (req: NextRequest, ctx) => {
  const id = ctx.params?.id as string
  if (!id) return writeError("machine id is required", 400)

  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return writeError("invalid request body", 400)
  }
  const parsed = CommunityMachineIdentityPatchSchema.safeParse(raw)
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid machine identity", details: flattenError(parsed.error) }, { status: 400 })
  }

  const machine = await queries.communityMachine.updateMachineIdentityForUser(getDb(ctx.env.DB), ctx.userId, id, parsed.data)
  if (!machine) return writeError("machine not found", 404)

  const summary = queries.communityMachine.toSummary(machine)
  void broadcastToUserSafe(ctx.userId, { type: WS_EVENTS.MACHINE_UPDATED, machine: summary })
  return writeJSON({ machine: summary })
})

export const GET = withAuth(communityActorPolicy(), async (_req, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const ownerId = ctx.actor.kind === "bot" ? ctx.actor.ownerUserId : ctx.actor.userId
  const machine = await queries.communityBot.getMachineForOwner(db, ctx.params?.id as string, ownerId)
  if (!machine) return writeJSON({ error: "machine not found", code: "MACHINE_NOT_FOUND", machineId: ctx.params?.id }, 404)
  if (machine.status !== "online") return writeJSON({ error: "Target machine is offline", code: "MACHINE_OFFLINE", machineId: machine.id }, 409)
  return writeJSON({ machineId: machine.id, status: machine.status, backends: projectMachineBackends(machine.availableRuntimes) })
})
