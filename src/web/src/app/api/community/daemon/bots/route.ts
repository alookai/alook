import { withAuth } from "@/lib/middleware/auth-policy"
import { NextResponse } from "next/server"
import { queries } from "@ameyateams/shared"
import { getDb, getPrimaryDb } from "@/lib/db"
import { machineAuthPolicy } from "@/lib/middleware/community-daemon-auth"

/**
 * GET /api/community/daemon/bots
 *
 * Returns the bots bound to THIS machine (scope is machineId, not userId —
 * a user may own bots across multiple machines, but each daemon only cares
 * about its own). Response shape is minimal — `id`, `name`, `discriminator`,
 * `description`, `ownerName`, `ownerDiscriminator` — for the daemon's
 * `botsById` cache and system-prompt assembly (`name`+`discriminator` pairs
 * into the bot's global handle; `ownerName`+`ownerDiscriminator` into the
 * owner's). No avatar (display-only, server does that).
 */
export const GET = withAuth(machineAuthPolicy, async (req, ctx) => {
  const includeInactive = req.nextUrl.searchParams.get("includeInactive") === "true"
  const db = includeInactive ? getPrimaryDb(ctx.env.DB) : getDb(ctx.env.DB)
  const bots = await queries.communityBot.listBotsForMachine(db, ctx.machineId, { includeInactive })
  return NextResponse.json({ bots })
})
