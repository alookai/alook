import {
  CollectMemeBodySchema,
  createLogger,
  MAX_USER_MEMES,
  normalizeMemeTag,
  PatchMemeBodySchema,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { requireHumanAuth } from "../middleware/auth"
import {
  collectAttachmentToUserMeme,
  mapUserMemeRowToDto,
  uploadUserMeme,
} from "../services/attachment-upload"
import { getDb, getPrimaryDb } from "../services/db"
import { scheduleCommunityMediaCleanup } from "../services/media-cleanup"
import { checkRateLimit } from "../services/rate-limit"
import type { AppEnv } from "../types"
import { parseJsonBody, tryGetExecutionCtx } from "./route-helpers"

const log = createLogger({ service: "api-community-memes-routes" })

function internalError(c: Context<AppEnv>, event: string, fields: Record<string, string>, err: unknown) {
  log.error(event, { ...fields, cause: err instanceof Error ? err.stack ?? err.message : String(err) })
  return c.json({ error: "internal error", code: "internal" }, 500)
}

export const memesRoutes = new Hono<AppEnv>()
  .get("/", requireHumanAuth(), async (c) => {
    const userId = c.get("humanAuth")!.userId
    try {
      const db = getDb(c.env.DB)
      const rows = await withD1Retry(
        () => queries.communityMeme.listUserMemes(db, userId, MAX_USER_MEMES),
        { route: "community/memes:list" },
      )
      return c.json({ memes: rows.map(mapUserMemeRowToDto) })
    } catch (err) {
      return internalError(c, "memes_list_failed", { userId }, err)
    }
  })
  .post("/", requireHumanAuth(), async (c) => {
    const userId = c.get("humanAuth")!.userId
    try {
      const rate = await checkRateLimit(c.env, "community:upload", userId)
      if (!rate.allowed) {
        return c.json(
          { error: "Upload limit reached. Try again shortly." },
          429,
          { "Retry-After": String(rate.retryAfterSec) },
        )
      }

      const db = getPrimaryDb(c.env.DB)
      const contentType = (c.req.header("content-type") ?? "").toLowerCase()

      let result
      if (contentType.startsWith("multipart/form-data")) {
        result = await uploadUserMeme({ req: c.req.raw, db, bucket: c.env.COMMUNITY_MEDIA, userId })
      } else if (contentType.startsWith("application/json")) {
        const [body, errRes] = await parseJsonBody(c.req.raw)
        if (errRes) return errRes
        const parsed = CollectMemeBodySchema.safeParse(body)
        if (!parsed.success) return c.json({ error: "invalid meme collect payload" }, 400)
        result = await collectAttachmentToUserMeme({
          db,
          bucket: c.env.COMMUNITY_MEDIA,
          userId,
          sourceAttachmentId: parsed.data.sourceAttachmentId,
          tag: parsed.data.tag,
        })
      } else {
        return c.json({ error: "Content-Type must be application/json or multipart/form-data" }, 400)
      }

      return result.ok
        ? c.json({ meme: result.meme, deduped: result.deduped }, result.status)
        : c.json({ error: result.error }, result.status)
    } catch (err) {
      return internalError(c, "memes_create_failed", { userId }, err)
    }
  })
  .patch("/:id", requireHumanAuth(), async (c) => {
    const userId = c.get("humanAuth")!.userId
    const memeId = c.req.param("id")
    const [body, errRes] = await parseJsonBody(c.req.raw)
    if (errRes) return errRes
    const parsed = PatchMemeBodySchema.safeParse(body)
    if (!parsed.success) return c.json({ error: "invalid tag" }, 400)
    const normalized = normalizeMemeTag(parsed.data.tag)
    if (!normalized.ok) return c.json({ error: normalized.error }, 400)

    try {
      const updated = await queries.communityMeme.updateUserMemeTag(
        getPrimaryDb(c.env.DB),
        userId,
        memeId,
        normalized.tag,
      )
      return updated ? c.json({ meme: mapUserMemeRowToDto(updated) }) : c.json({ error: "meme not found" }, 404)
    } catch (err) {
      return internalError(c, "memes_patch_failed", { userId, memeId }, err)
    }
  })
  .delete("/:id", requireHumanAuth(), async (c) => {
    const userId = c.get("humanAuth")!.userId
    const memeId = c.req.param("id")
    try {
      const db = getPrimaryDb(c.env.DB)
      const result = await queries.communityMeme.deleteUserMeme(db, userId, memeId)
      if (!result.deleted) return c.json({ error: "meme not found" }, 404)
      if (result.orphanedR2Keys.length > 0) {
        scheduleCommunityMediaCleanup(c.env.COMMUNITY_MEDIA, tryGetExecutionCtx(c), {
          keys: result.orphanedR2Keys,
          warning: { event: "meme_delete_r2_cleanup_failed", fields: { userId, memeId } },
          db,
        })
      }
      return c.json({ deleted: true as const, id: memeId })
    } catch (err) {
      return internalError(c, "memes_delete_failed", { userId, memeId }, err)
    }
  })
