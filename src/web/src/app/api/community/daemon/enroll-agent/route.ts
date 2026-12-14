import { withAuth } from "@/lib/middleware/auth-policy"
import { flattenError } from "zod"
import { NextResponse } from "next/server"
import { queries, withD1Retry } from "@alook/shared/db"
import { CommunityDaemonEnrollAgentRequestSchema, type CommunityDaemonEnrollAgentResponse } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { machineAuthPolicy } from "@/lib/middleware/community-daemon-auth"

/**
 * POST /api/community/daemon/enroll-agent
 *
 * Given a valid Bearer `cmk_...` credential, mint (or reuse) a per-agent
 * runner key (`crk_...`) scoped to (userId, machineId, agentId). The daemon's
 * `CredentialBroker` swaps this runner key in for the agent's per-launch
 * voucher at its local credential proxy, so subprocess CLIs never see it
 * directly — they only reach canonical `/api/community/*` REST doors through
 * that proxy.
 */
export const POST = withAuth(machineAuthPolicy, async (req, ctx) => {
  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 })
  }
  const parsed = CommunityDaemonEnrollAgentRequestSchema.safeParse(raw)
  if (!parsed.success) {
    return NextResponse.json(
      { error: "invalid payload", details: flattenError(parsed.error) },
      { status: 400 }
    )
  }

  const db = getPrimaryDb(ctx.env.DB)

  // Bot enrollment invariant: the target bot must be
  //   user.id = agentId AND isBot AND ownerUserId = ctx.userId AND deletedAt IS NULL
  // AND its binding must point to this machine. Prevents a compromised daemon
  // on machine A from minting a `crk_` for a bot bound to machine B (which
  // would otherwise slip through the old blind-mint path).
  const isRealDb = typeof (db as { select?: unknown })?.select === "function"
  if (isRealDb) {
    const target = await withD1Retry(
      () => queries.communityBatchReads.getEnrollableBotForMachine(db, parsed.data.agentId),
      { route: "community/daemon/enroll-agent:target" }
    )
    if (
      !target ||
      target.isBot !== true ||
      target.ownerUserId !== ctx.userId ||
      target.deletedAt !== null
    ) {
      return NextResponse.json({ error: "bot not found" }, { status: 404 })
    }
    if (!target.binding || !target.binding.isActive || target.binding.machineId !== ctx.machineId) {
      return NextResponse.json({ error: "bot not on this machine" }, { status: 404 })
    }
  } else {
    const target = await withD1Retry(
      () => queries.user.getUserInternal(db, parsed.data.agentId),
      { route: "community/daemon/enroll-agent:target" }
    )
    if (
      !target ||
      target.isBot !== true ||
      target.ownerUserId !== ctx.userId ||
      target.deletedAt !== null
    ) {
      return NextResponse.json({ error: "bot not found" }, { status: 404 })
    }
    const binding = await withD1Retry(
      () => queries.communityBot.getBotBinding(db, parsed.data.agentId),
      { route: "community/daemon/enroll-agent:binding" }
    )
    if (!binding || !binding.isActive || binding.machineId !== ctx.machineId) {
      return NextResponse.json({ error: "bot not on this machine" }, { status: 404 })
    }
  }

  const { runnerKey } = await queries.communityMachine.mintAgentRunnerKey(db, {
    userId: ctx.userId,
    machineId: ctx.machineId,
    agentId: parsed.data.agentId,
  })

  const body: CommunityDaemonEnrollAgentResponse = { runnerKey, expiresAt: null }
  return NextResponse.json(body)
})
