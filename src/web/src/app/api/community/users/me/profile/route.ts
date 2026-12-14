import { withAuth } from "@/lib/middleware/auth-policy"
import { NextRequest, NextResponse } from "next/server"
import { queries } from "@alook/shared/db"
import { parseCommunitySelfProfileRead, MAX_PROFILE_ABOUT_LENGTH, MAX_STATUS_TEXT_LENGTH, MAX_EMOJI_BYTES, BANNER_COLOR_REGEX, validateCommunityName } from "@alook/shared"
import { getDb, getPrimaryDb } from "@/lib/db"
import { getAuth } from "@/lib/auth"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { fanOutProfileUpdate, fanOutStatusUpdate } from "@/lib/community/server/fanout.server"
import { pushBotEventToMachine } from "@/lib/community/bots/bot-push"
import { canonicalUserImage } from "@/lib/community/storage"
import { readCommunitySelfProfile } from "@/lib/community/server/self-profile.server"

export const GET = withAuth(communityActorPolicy(), async (_req, ctx) => {
  const db = getDb(ctx.env.DB)
  const userId = ctx.actor.userId
  const self = await readCommunitySelfProfile(db, userId)
  return self ? writeJSON(self.profile) : writeError("profile not found", 404)
})

export const PATCH = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const db = getPrimaryDb(ctx.env.DB)
  const userId = ctx.actor.userId

  let body: {
    name?: string
    aboutMe?: string
    bannerColor?: string | null
    statusEmoji?: string | null
    statusText?: string | null
  }
  try {
    body = await req.json()
  } catch {
    return writeError("invalid request body", 400)
  }

  if (ctx.actor.kind === "bot") {
    const forbidden = ["name", "bannerColor", "statusEmoji", "statusText"] as const
    if (forbidden.some((field) => body[field] !== undefined)) {
      return writeError("forbidden: bots may only update aboutMe", 403)
    }
  }

  if (
    body.aboutMe === undefined &&
    body.bannerColor === undefined &&
    body.name === undefined &&
    body.statusEmoji === undefined &&
    body.statusText === undefined
  ) {
    return writeError("no changes provided", 400)
  }

  // Set only when a rename actually happens — carries the Set-Cookie
  // headers `auth.api.updateUser` mints so they can be forwarded on the
  // final response (see the return below).
  let renameCookieHeaders: Headers | undefined

  if (body.name !== undefined && ctx.actor.kind === "human") {
    if (typeof body.name !== "string") return writeError("name must be a string", 400)
    const trimmed = body.name.trim()
    // Rejects empty, over-length, and names with `#`/`@`/line breaks — the last
    // keeps `@Name#dddd` mention grammar unambiguous. The auth `update.before`
    // hook sanitizes as a backstop for the raw `/update-user` path; this 400 is
    // the clean-UX message for the in-app rename.
    const nameCheck = validateCommunityName(trimmed)
    if (!nameCheck.ok) return writeError(nameCheck.reason, 400)
    // Goes through Better-Auth's own `/update-user` rather than a raw
    // Drizzle write — it updates the DB row AND re-signs the
    // `session_token`/`session_data` cookies in the same call, so a
    // refresh right after renaming doesn't read a stale cached session
    // (the bug this fixes: cookieCache — auth.ts's `session.cookieCache`,
    // 5min TTL — previously never got invalidated by a raw DB write).
    const auth = getAuth(ctx.env)
    const result = (await auth.api.updateUser({
      body: { name: trimmed },
      headers: req.headers,
      returnHeaders: true,
    })) as { headers: Headers }
    renameCookieHeaders = result.headers

  }

  const data: {
    aboutMe?: string
    bannerColor?: string | null
    statusEmoji?: string | null
    statusText?: string | null
  } = {}
  if (body.aboutMe !== undefined) {
    if (typeof body.aboutMe !== "string") return writeError("aboutMe must be a string", 400)
    if (body.aboutMe.length > MAX_PROFILE_ABOUT_LENGTH) {
      return writeError(`aboutMe must be ≤ ${MAX_PROFILE_ABOUT_LENGTH} characters`, 400)
    }
    data.aboutMe = body.aboutMe
  }
  if (body.bannerColor !== undefined) {
    if (body.bannerColor !== null) {
      // Hex-only allowlist prevents CSS injection if the value is ever
      // rendered into a style attribute.
      if (typeof body.bannerColor !== "string" || !BANNER_COLOR_REGEX.test(body.bannerColor.trim())) {
        return writeError("bannerColor must be a hex color like #aabbcc", 400)
      }
      data.bannerColor = body.bannerColor.trim()
    } else {
      data.bannerColor = null
    }
  }
  if (body.statusEmoji !== undefined) {
    if (body.statusEmoji !== null) {
      if (typeof body.statusEmoji !== "string") return writeError("statusEmoji must be a string", 400)
      if (Buffer.byteLength(body.statusEmoji, "utf8") > MAX_EMOJI_BYTES) {
        return writeError(`statusEmoji must be ≤ ${MAX_EMOJI_BYTES} bytes`, 400)
      }
      data.statusEmoji = body.statusEmoji
    } else {
      data.statusEmoji = null
    }
  }
  if (body.statusText !== undefined) {
    if (body.statusText !== null) {
      if (typeof body.statusText !== "string") return writeError("statusText must be a string", 400)
      if (body.statusText.length > MAX_STATUS_TEXT_LENGTH) {
        return writeError(`statusText must be ≤ ${MAX_STATUS_TEXT_LENGTH} characters`, 400)
      }
      data.statusText = body.statusText
    } else {
      data.statusText = null
    }
  }

  let botPushTarget: {
    machineId: string
    ownerName: string
    ownerDiscriminator: string
  } | null = null

  if (ctx.actor.kind === "bot" && data.aboutMe !== undefined) {
    const botBinding = await queries.communityBot.getBotBindingWithOwner(db, userId)
    if (botBinding?.isActive && botBinding.machineId) {
      const botOwner = await queries.user.getUserPublic(db, botBinding.ownerUserId)
      if (!botOwner) {
        return writeError(
          "bot owner not resolvable — refusing to push a bot update with unresolved ownership",
          500,
        )
      }
      botPushTarget = {
        machineId: botBinding.machineId,
        ownerName: botOwner.name,
        ownerDiscriminator: botOwner.discriminator,
      }
    }
  }

  if (ctx.actor.kind === "bot" && data.aboutMe !== undefined) {
    await queries.communityUserProfile.updateBotProfileAboutMe(db, userId, data.aboutMe)
  } else if (
    data.aboutMe !== undefined ||
    data.bannerColor !== undefined ||
    data.statusEmoji !== undefined ||
    data.statusText !== undefined
  ) {
    await queries.communityUserProfile.updateProfile(db, userId, data)
  }

  const canonical = await queries.communityUserProfile.getPublicProfileForViewer(
    db,
    userId,
    userId,
  )
  if (!canonical) return writeError("user not found", 404)

  // Fan out only when a status field was actually part of this patch — a
  // plain aboutMe-only save must not trigger a broadcast.
  if (data.statusEmoji !== undefined || data.statusText !== undefined) {
    await fanOutStatusUpdate(
      userId,
      canonical.statusEmoji,
      canonical.statusText,
      ctx.actor.kind === "bot" ? ctx.actor.ownerUserId : null,
    )
  }

  if (
    body.name !== undefined
    || data.aboutMe !== undefined
    || data.bannerColor !== undefined
  ) {
    await fanOutProfileUpdate(canonical)
  }

  if (botPushTarget) {
    await pushBotEventToMachine(ctx.env, botPushTarget.machineId, {
      type: "bot:updated",
      botId: userId,
      name: canonical.name,
      discriminator: canonical.discriminator,
      description: canonical.aboutMe || undefined,
      ownerName: botPushTarget.ownerName,
      ownerDiscriminator: botPushTarget.ownerDiscriminator,
    })
  }

  // Normalise the response shape — same as GET — so callers don't see
  // `userId` leak through on PATCH.
  const res = writeJSON(parseCommunitySelfProfileRead({
    id: canonical.id,
    name: canonical.name,
    discriminator: canonical.discriminator,
    avatar: canonicalUserImage(
      canonical.id,
      canonical.image,
      canonical.avatarVersion,
    ),
    avatarVersion: canonical.avatarVersion,
    aboutMe: canonical.aboutMe,
    bannerColor: canonical.bannerColor,
    statusEmoji: canonical.statusEmoji,
    statusText: canonical.statusText,
  }, userId))

  // Forward the re-signed session cookies from a rename so the browser
  // picks up the new name immediately — `withAuth` also forwards its own
  // `getSession` Set-Cookie separately; both can land on the same response
  // (harmless — the browser applies the last Set-Cookie for a given name).
  if (renameCookieHeaders) {
    const setCookies = renameCookieHeaders.getSetCookie()
    if (setCookies.length > 0) {
      const mutableRes = new NextResponse(res.body, res)
      for (const cookie of setCookies) {
        mutableRes.headers.append("Set-Cookie", cookie)
      }
      return mutableRes
    }
  }

  return res
})
