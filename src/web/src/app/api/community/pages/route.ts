import { NextResponse } from "next/server"
import { z } from "zod"
import { queries } from "@alook/shared/db"
import { readBoundedJsonRequest } from "@alook/shared"
import { withAuth } from "@/lib/middleware/auth-policy"
import { communityActorPolicy, requireBot } from "@/lib/middleware/community-actor"
import { getDb, getPrimaryDb } from "@/lib/db"
import { registerDocAttachment, registerPageArchive } from "@alook/shared/page-publish"

const bodySchema = z.strictObject({
  archiveAttachmentId: z.string().min(1).max(128),
  type: z.enum(["page", "docs"]).optional(),
  title: z.string().trim().min(1).max(256).optional(),
})

export const POST = withAuth(communityActorPolicy(), async (req, ctx) => {
  const actor = requireBot(ctx.actor)
  if (!actor.ok) return actor.response
  const raw = await readBoundedJsonRequest(req, 2048)
  const body = bodySchema.safeParse(raw.ok ? raw.value : null)
  if (!body.success) return NextResponse.json({ error: "Invalid Page archive" }, { status: 400 })
  const register = body.data.type === "docs" ? registerDocAttachment : registerPageArchive
  const result = body.data.title !== undefined
    ? await register(
        getPrimaryDb(ctx.env.DB),
        ctx.env,
        actor.bot.ownerUserId,
        actor.bot.userId,
        body.data.archiveAttachmentId,
        body.data.title,
      )
    : await register(
        getPrimaryDb(ctx.env.DB),
        ctx.env,
        actor.bot.ownerUserId,
        actor.bot.userId,
        body.data.archiveAttachmentId,
      )
  const responseHeaders: Record<string, string> = { "Cache-Control": "private, no-store" }
  if (result.ok && "etag" in result && result.etag) {
    responseHeaders.ETag = `"${result.etag}"`
  }
  return NextResponse.json(
    result.ok
      ? result.page
      : {
          error: result.error,
          ...("code" in result && result.code ? { code: result.code } : {}),
          ...("hint" in result && result.hint ? { hint: result.hint } : {}),
          ...("limit" in result && result.limit !== undefined ? { limit: result.limit } : {}),
          ...("ownedCount" in result && result.ownedCount !== undefined ? { ownedCount: result.ownedCount } : {}),
        },
    { status: result.ok ? 201 : result.status, headers: responseHeaders },
  )
})

const listSchema = z.strictObject({ limit: z.coerce.number().int().min(1).max(100).default(50), cursor: z.string().max(512).optional() })
const cursorSchema = z.strictObject({ createdAt: z.string().min(1).max(64), id: z.string().min(1).max(128) })
export const GET = withAuth(communityActorPolicy(), async (req, ctx) => {
  const ownerUserId = ctx.actor.kind === "bot" ? ctx.actor.ownerUserId : ctx.actor.userId
  const params = listSchema.safeParse(Object.fromEntries(new URL(req.url).searchParams))
  if (!params.success) return NextResponse.json({ error: "Invalid Page list query" }, { status: 400 })
  let cursor: z.infer<typeof cursorSchema> | undefined
  if (params.data.cursor) {
    try { cursor = cursorSchema.parse(JSON.parse(Buffer.from(params.data.cursor, "base64url").toString("utf8"))) }
    catch { return NextResponse.json({ error: "Invalid Page cursor" }, { status: 400 }) }
  }
  const result = await queries.communityPage.listOwnedPages(getDb(ctx.env.DB), ownerUserId, { limit: params.data.limit, cursor })
  return NextResponse.json({ ...result, ...(result.nextCursor ? { nextCursor: Buffer.from(JSON.stringify(result.nextCursor)).toString("base64url") } : {}) }, { headers: { "Cache-Control": "private, no-store" } })
})
