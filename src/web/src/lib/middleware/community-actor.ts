import { NextRequest, NextResponse } from "next/server"
import { getCloudflareContext } from "@opennextjs/cloudflare"
import { getDb, getPrimaryDb } from "@/lib/db"
import { resolveHumanAuth } from "./auth"
import type { AuthPolicy } from "./auth-policy"
import { COMMUNITY_BOT_ACTOR_HEADER, WORK_THREAD_HEADER } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { resolveBotActor, resolveOwnedBotActor } from "./community-agent-runner-auth"
import { protectCommunityJsonResponse, rejectUnknownCommunityContract, varyPrivateResponseByCredentials } from "./response-cache"

type CommunityStandardActor =
  | {
      kind: "human"
      userId: string
      email: string
      /**
       * The session user's `isBot` flag, carried through from withAuth's
       * AuthContext. Always false in production (a bot session is rejected at
       * 401 before the handler runs) — this is the belt-and-suspenders signal
       * friend-graph write routes assert as a last-line backstop against a
       * future auth regression (see friends/request). Preserved here so the
       * dual-actor fold doesn't drop the guard withAuth's context exposed.
       */
      isBot?: boolean
    }
  | {
      kind: "bot"
      /** The bot's OWN user id (`= botUserId`). */
      userId: string
      /** The bot's OWNER (the human who minted the runner key). */
      ownerUserId: string
      machineId: string
      /** Server-internal binding state resolved by runner auth. */
      isActive: boolean
      delegatedByUserId?: string
    }

type CommunityWorkThreadMachineActor = {
  kind: "work_thread_machine"
  /** Owner's own human user id (work threads run with owner identity, no bot account). */
  userId: string
  ownerUserId: string
  machineId: string
  workThreadId: string
}

export type CommunityActor = CommunityStandardActor | CommunityWorkThreadMachineActor

interface CommunityStandardActorContext {
  env: Env
  actor: CommunityStandardActor
  params?: Record<string, string>
}

interface CommunityActorContext {
  env: Env
  actor: CommunityActor
  params?: Record<string, string>
}

export type CommunityActorHandler = (
  req: NextRequest,
  ctx: CommunityActorContext,
) => Promise<NextResponse | Response>

export function communityActorPolicy(options: {
  allowInactiveBot?: boolean
  allowWorkThreadMachine: true
}): AuthPolicy<CommunityActorContext>
export function communityActorPolicy(options?: {
  allowInactiveBot?: boolean
  allowWorkThreadMachine?: false
}): AuthPolicy<CommunityStandardActorContext>
export function communityActorPolicy(
  options: { allowInactiveBot?: boolean; allowWorkThreadMachine?: boolean } = {},
): AuthPolicy<CommunityActorContext> | AuthPolicy<CommunityStandardActorContext> {
  return {
    respond: protectCommunityJsonResponse,
    resolve: async req => {
      const authHeader = req.headers.get("Authorization")

      if (authHeader?.startsWith("Bearer ") && authHeader.slice(7).trim().startsWith("cmk_")) {
        if (!options.allowWorkThreadMachine) {
          return NextResponse.json({ error: "forbidden: not available to work threads" }, { status: 403 })
        }
        if (req.headers.has(COMMUNITY_BOT_ACTOR_HEADER)) {
          return NextResponse.json({ error: "machine keys cannot select a bot" }, { status: 403 })
        }
        const workThreadId = req.headers.get(WORK_THREAD_HEADER)?.trim() ?? ""
        if (!workThreadId) {
          return NextResponse.json({ error: "missing X-Work-Thread-Id header" }, { status: 400 })
        }
        const { env } = await getCloudflareContext({ async: true })
        const cloudflareEnv = env as Env
        const db = getPrimaryDb(cloudflareEnv.DB)
        const raw = authHeader.slice(7).trim()
        const cred = await withD1Retry(
          () => queries.communityMachine.findActiveCredentialByBearer(db, raw),
          { route: "community-actor:work-thread-machine" },
        )
        if (!cred) {
          return NextResponse.json({ error: "invalid machine key" }, { status: 401 })
        }
        const thread = await withD1Retry(
          () => queries.communityWorkThread.getWorkThreadByChannelId(db, workThreadId),
          { route: "community-actor:work-thread-scope" },
        )
        if (!thread || thread.ownerUserId !== cred.userId || thread.machineId !== cred.machineId) {
          return NextResponse.json({ error: "work thread not found" }, { status: 404 })
        }
        const unsupported = rejectUnknownCommunityContract(req, true)
        if (unsupported) return unsupported
        return {
          context: {
            env: cloudflareEnv,
            actor: {
              kind: "work_thread_machine",
              userId: cred.userId,
              ownerUserId: cred.userId,
              machineId: cred.machineId,
              workThreadId,
            },
          },
          finish: varyPrivateResponseByCredentials,
        }
      }

      if (authHeader?.startsWith("Bearer ") && authHeader.slice(7).trim().startsWith("crk_")) {
        if (req.headers.has(COMMUNITY_BOT_ACTOR_HEADER)) {
          return NextResponse.json({ error: "runner keys cannot select another bot" }, { status: 403 })
        }
        const { env } = await getCloudflareContext({ async: true })
        const cloudflareEnv = env as Env
        const db = getDb(cloudflareEnv.DB)

        const resolved = await resolveBotActor(db, authHeader, {
          allowInactive: options.allowInactiveBot,
        })
        if (resolved.kind === "error") return resolved.response
        // A crk_ bearer that resolves to `not_bot` is unreachable (the guard above
        // guarantees the crk_ prefix), but treat it as an auth failure rather than
        // silently falling through to the human path.
        if (resolved.kind === "not_bot") {
          return NextResponse.json({ error: "invalid runner key" }, { status: 401 })
        }

        const unsupported = rejectUnknownCommunityContract(req, true)
        if (unsupported) return unsupported
        return {
          context: {
            env: cloudflareEnv,
            actor: {
              kind: "bot",
              userId: resolved.actor.botUserId,
              ownerUserId: resolved.actor.ownerUserId,
              machineId: resolved.actor.machineId,
              isActive: resolved.actor.isActive,
            },
          },
          finish: varyPrivateResponseByCredentials,
        }
      }

      const human = await resolveHumanAuth(req)
      if (human instanceof Response) return human
      const humanCtx = human.context
      const selectedBotId = req.headers.get(COMMUNITY_BOT_ACTOR_HEADER)
      if (selectedBotId !== null) {
        const resolved = await resolveOwnedBotActor(getDb(humanCtx.env.DB), selectedBotId, humanCtx.userId, { allowInactive: options.allowInactiveBot })
        if (resolved.kind === "error") return human.finish ? human.finish(resolved.response) : resolved.response
        return {
          context: {
            env: humanCtx.env,
            actor: { kind: "bot", userId: resolved.actor.botUserId, ownerUserId: resolved.actor.ownerUserId, machineId: resolved.actor.machineId, isActive: resolved.actor.isActive, delegatedByUserId: humanCtx.userId },
          },
          finish: human.finish,
        }
      }
      return {
        context: {
          env: humanCtx.env,
          actor: {
            kind: "human",
            userId: humanCtx.userId,
            email: humanCtx.email,
            isBot: humanCtx.user?.isBot,
          },
        },
        finish: human.finish,
      }
    },
  }
}

/**
 * Guard for a route (or branch) that a bot must NEVER reach — the privilege-
 * escalation red line (`/bots/*`, `/daemon/*`, human management surfaces) and
 * the human side of a bot-only verb. Returns a 403 `NextResponse` when the
 * actor is a bot, else `null` (proceed). Enforced by the actor's authz, not by
 * "no one calls it".
 */
export function rejectBot(actor: CommunityActor): NextResponse | null {
  if (actor.kind === "bot" || actor.kind === "work_thread_machine") {
    return NextResponse.json({ error: "forbidden: not available to bots" }, { status: 403 })
  }
  return null
}

export type BotOrWorkThreadActor =
  | { kind: "bot"; userId: string; ownerUserId: string; machineId: string }
  | { kind: "work_thread_machine"; userId: string; ownerUserId: string; machineId: string; workThreadId: string }

export function requireBotOrWorkThread(
  actor: CommunityActor,
): { ok: true; actor: BotOrWorkThreadActor } | { ok: false; response: NextResponse } {
  if (actor.kind === "bot" || actor.kind === "work_thread_machine") {
    return { ok: true, actor }
  }
  return { ok: false, response: NextResponse.json({ error: "forbidden: bot or work thread required" }, { status: 403 }) }
}

/** The bot arm of {@link CommunityActor}, with `ownerUserId`/`machineId`. */
export type BotActor = Extract<CommunityActor, { kind: "bot" }>

/**
 * Symmetric guard for a bot-only verb (inboxPull/inboxSnapshot/ack/nap, and
 * resolve as a bot op): a human actor → 403 (capability symmetry, Gener #116).
 *
 * Returns the NARROWED bot actor on success so callers get typed access to
 * `ownerUserId`/`machineId` (nap, joinServer, friendRequest need them) without
 * a second discriminant check. Usage:
 *   const gate = requireBot(ctx.actor)
 *   if (!gate.ok) return gate.response
 *   gate.bot.userId // + .ownerUserId / .machineId
 */
export function requireBot(
  actor: CommunityActor,
): { ok: true; bot: BotActor } | { ok: false; response: NextResponse } {
  if (actor.kind !== "bot") {
    return { ok: false, response: NextResponse.json({ error: "forbidden: bot-only endpoint" }, { status: 403 }) }
  }
  return { ok: true, bot: actor }
}
