import {
  CollectMemeBodySchema,
  createLogger,
  MAX_USER_MEMES,
  normalizeMemeTag,
  PatchMemeBodySchema,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../middleware/auth"
import { getDb, getPrimaryDb } from "../services/db"
import {
  deleteCommunityMediaObjects,
  scheduleCommunityMediaCleanup,
} from "../services/media-cleanup"
import {
  collectAttachmentToUserMeme,
  mapUserMemeRowToDto,
  uploadUserMeme,
} from "../services/meme-storage"
import { checkRateLimit } from "../services/rate-limit"
import type { AppEnv } from "../types"
import { tryGetExecutionCtx } from "./route-helpers"

const log = createLogger({ service: "api-community-memes-routes" })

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
      log.error("memes_list_failed", {
        userId,
        cause: err instanceof Error ? err.stack ?? err.message : String(err),
      })
      return c.json({ error: "internal error", code: "internal" }, 500)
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

      if (contentType.startsWith("multipart/form-data")) {
        const result = await uploadUserMeme({
          req: c.req.raw,
          db,
          bucket: c.env.COMMUNITY_MEDIA,
          executionCtx: tryGetExecutionCtx(c),
          userId,
        })
        if (!result.ok) {
          return c.json({ error: result.error }, result.status)
        }
        return c.json({ meme: result.meme, deduped: result.deduped }, result.status)
      }

      if (contentType.startsWith("application/json")) {
        let rawBody: unknown
        try {
          rawBody = await c.req.raw.json()
        } catch {
          return c.json({ error: "invalid request body" }, 400)
        }
        const parsed = CollectMemeBodySchema.safeParse(rawBody)
        if (!parsed.success) {
          return c.json({ error: "invalid meme collect payload" }, 400)
        }
        const result = await collectAttachmentToUserMeme({
          db,
          bucket: c.env.COMMUNITY_MEDIA,
          executionCtx: tryGetExecutionCtx(c),
          userId,
          sourceAttachmentId: parsed.data.sourceAttachmentId,
          tag: parsed.data.tag,
        })
        if (!result.ok) {
          return c.json({ error: result.error }, result.status)
        }
        return c.json({ meme: result.meme, deduped: result.deduped }, result.status)
      }

      return c.json(
        { error: "Content-Type must be application/json or multipart/form-data" },
        400,
      )
    } catch (err) {
      log.error("memes_create_failed", {
        userId,
        cause: err instanceof Error ? err.stack ?? err.message : String(err),
      })
      return c.json({ error: "internal error", code: "internal" }, 500)
    }
  })
  .patch("/:id", requireHumanAuth(), async (c) => {
    const userId = c.get("humanAuth")!.userId
    const memeId = c.req.param("id")
    if (!memeId) {
      return c.json({ error: "meme not found" }, 404)
    }

    let rawBody: unknown
    try {
      rawBody = await c.req.raw.json()
    } catch {
      return c.json({ error: "invalid request body" }, 400)
    }
    const parsed = PatchMemeBodySchema.safeParse(rawBody)
    if (!parsed.success) {
      return c.json({ error: "invalid tag" }, 400)
    }
    const normalized = normalizeMemeTag(parsed.data.tag)
    if (!normalized.ok) {
      return c.json({ error: normalized.error }, 400)
    }

    try {
      const db = getPrimaryDb(c.env.DB)
      const updated = await queries.communityMeme.updateUserMemeTag(
        db,
        userId,
        memeId,
        normalized.tag,
      )
      if (!updated) {
        return c.json({ error: "meme not found" }, 404)
      }
      return c.json({ meme: mapUserMemeRowToDto(updated) })
    } catch (err) {
      log.error("memes_patch_failed", {
        userId,
        memeId,
        cause: err instanceof Error ? err.stack ?? err.message : String(err),
      })
      return c.json({ error: "internal error", code: "internal" }, 500)
    }
  })
  .delete("/:id", requireHumanAuth(), async (c) => {
    const userId = c.get("humanAuth")!.userId
    const memeId = c.req.param("id")
    if (!memeId) {
      return c.json({ error: "meme not found" }, 404)
    }

    try {
      const db = getPrimaryDb(c.env.DB)
      const result = await queries.communityMeme.deleteUserMeme(db, userId, memeId)
      if (!result.deleted) {
        return c.json({ error: "meme not found" }, 404)
      }
      if (result.orphanedR2Keys.length > 0) {
        const executionCtx = tryGetExecutionCtx(c)
        if (executionCtx) {
          scheduleCommunityMediaCleanup(c.env.COMMUNITY_MEDIA, executionCtx, {
            keys: result.orphanedR2Keys,
            warning: {
              event: "meme_delete_r2_cleanup_failed",
              fields: { userId, memeId },
            },
            db,
          })
        } else {
          void deleteCommunityMediaObjects(c.env.COMMUNITY_MEDIA, result.orphanedR2Keys).catch(
            async () => {
              await queries.reliability
                .enqueuePendingMediaCleanupKeys(db, result.orphanedR2Keys)
                .catch(() => undefined)
            },
          )
        }
      }
      return c.json({ deleted: true as const, id: memeId })
    } catch (err) {
      log.error("memes_delete_failed", {
        userId,
        memeId,
        cause: err instanceof Error ? err.stack ?? err.message : String(err),
      })
      return c.json({ error: "internal error", code: "internal" }, 500)
    }
  })
