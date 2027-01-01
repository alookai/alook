import {
  builtinMemeLegacyR2Key,
  builtinMemeR2Key,
  CollectMemeBodySchema,
  createLogger,
  findBuiltinMemeBySlug,
  MAX_USER_MEMES,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono, type Context } from "hono"
import { apiError } from "../middleware/api-error"
import { requireHumanAuth } from "../middleware/auth"
import { handleRouteInternalError } from "../middleware/error-handler"
import { recordAnalyticsEvent } from "../services/analytics"
import { readAnalyticsConsent } from "../services/misc-domain"
import {
  collectAttachmentToUserMeme,
  mapUserMemeRowToDto,
  uploadUserMeme,
} from "../services/attachment-upload"
import { getDb, getPrimaryDb } from "../services/db"
import { scheduleCommunityMediaCleanup } from "../services/media-cleanup"
import { getConditionalMediaResponse } from "../services/r2-conditional-media"
import { checkRateLimit } from "../services/rate-limit"
import type { AppEnv } from "../types"
import { parseJsonBody, tryGetExecutionCtx } from "./route-helpers"

const log = createLogger({ service: "api-community-memes-routes" })

function internalError(c: Context<AppEnv>, event: string, fields: Record<string, string>, err: unknown) {
  return handleRouteInternalError(c, log, event, fields, err)
}

const BUILTIN_MEME_SHORT_CACHE = "public, max-age=60"
const BUILTIN_MEME_IMMUTABLE_CACHE = "public, max-age=31536000, immutable"

function builtinMemeVersion(url: string): string | null {
  return new URL(url, "https://alook.ai").searchParams.get("v")
}

export const memesRoutes = new Hono<AppEnv>()
  .get("/builtin/:slug", async (c) => {
    const builtin = findBuiltinMemeBySlug(c.req.param("slug"))
    if (!builtin) return apiError(c, 404, "builtin_meme_not_found", "builtin meme not found")
    try {
      const expectedVersion = builtinMemeVersion(builtin.url)
      const isCanonicalVersion = expectedVersion !== null && c.req.query("v") === expectedVersion
      let contentType = "image/webp"
      let res = await getConditionalMediaResponse(
        c.env.COMMUNITY_MEDIA,
        builtinMemeR2Key(builtin.slug),
        c.req.raw,
        {
          cacheControl: isCanonicalVersion ? BUILTIN_MEME_IMMUTABLE_CACHE : BUILTIN_MEME_SHORT_CACHE,
          defaultContentType: contentType,
        },
      )
      if (!res) {
        contentType = "image/gif"
        res = await getConditionalMediaResponse(
          c.env.COMMUNITY_MEDIA,
          builtinMemeLegacyR2Key(builtin.slug),
          c.req.raw,
          { cacheControl: BUILTIN_MEME_SHORT_CACHE, defaultContentType: contentType },
        )
      }
      if (!res) return apiError(c, 404, "builtin_meme_not_found", "builtin meme not found")
      res.headers.set("Content-Type", contentType)
      res.headers.set("Content-Disposition", "inline")
      res.headers.set("Content-Security-Policy", "sandbox; default-src 'none'")
      res.headers.set("X-Content-Type-Options", "nosniff")
      return res
    } catch (err) {
      return internalError(c, "memes_builtin_read_failed", { slug: builtin.slug }, err)
    }
  })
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
        return apiError(c, 429, "rate_limited", "Upload limit reached. Try again shortly.", undefined, {
          "Retry-After": String(rate.retryAfterSec),
        })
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
        if (!parsed.success) return apiError(c, 400, "invalid_meme_payload", "invalid meme collect payload")
        result = await collectAttachmentToUserMeme({
          db,
          bucket: c.env.COMMUNITY_MEDIA,
          userId,
          sourceAttachmentId: parsed.data.sourceAttachmentId,
        })
      } else {
        return apiError(
          c,
          400,
          "unsupported_content_type",
          "Content-Type must be application/json or multipart/form-data",
        )
      }

      if (result.ok && readAnalyticsConsent(c.req.raw.headers.get("cookie") ?? "") !== "denied") {
        recordAnalyticsEvent(c.env, { kind: "feature", name: "feature.use", actorId: userId, surface: "meme_library", target: "sticker_meme" })
      }
      return result.ok
        ? "builtin" in result
          ? c.json({ meme: null, deduped: true as const, builtin: true as const, builtinSlug: result.builtinSlug }, result.status)
          : c.json({ meme: result.meme, deduped: result.deduped }, result.status)
        : apiError(c, result.status, result.code, result.error, result.params)
    } catch (err) {
      return internalError(c, "memes_create_failed", { userId }, err)
    }
  })
  .delete("/:id", requireHumanAuth(), async (c) => {
    const userId = c.get("humanAuth")!.userId
    const memeId = c.req.param("id")
    try {
      const db = getPrimaryDb(c.env.DB)
      const result = await queries.communityMeme.deleteUserMeme(db, userId, memeId)
      if (!result.deleted) return apiError(c, 404, "meme_not_found", "meme not found")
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
