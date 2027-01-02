import {
  readBoundedJsonRequest,
  type AlookPageWriterSummary,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { authorizeHouseholdBotPageMutation } from "@alook/shared/doc-storage"
import { Hono, type Context } from "hono"
import { z } from "zod"
import { requireCommunityActor } from "../middleware/auth"
import { getActorEgress } from "../services/actor-egress"
import { apiErrorResponse } from "../services/api-error"
import { getPrimaryDb } from "../services/db"
import { checkRateLimit } from "../services/rate-limit"
import type { AppEnv } from "../types"
import { actorOwnerId, pageErr, pageRateLimit, PRIVATE_NO_STORE } from "./pages-assets"

const grantWriterBodySchema = z.strictObject({
  handle: z.string().trim().min(1).max(128),
})

export async function loadProjectedPageWriters(
  c: Context<AppEnv>,
  db: Database,
  pageId: string,
  viewerId: string,
): Promise<AlookPageWriterSummary[]> {
  const rows = await queries.communityPage.listPageWriters(db, pageId)
  return getActorEgress(c, db, viewerId).projectPageWriters(rows)
}

export const pagesWriterRoutes = new Hono<AppEnv>()
  .get("/:id/writers", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const ownerUserId = actorOwnerId(actor)
    const db = getPrimaryDb(c.env.DB)
    const page = await queries.communityPage.getOwnedPage(db, c.req.param("id"), ownerUserId)
    if (!page) return pageErr(404, "page_not_found", "Page not found", PRIVATE_NO_STORE)
    const writers = await loadProjectedPageWriters(c, db, page.id, actor.userId)
    return Response.json({ writers }, { headers: PRIVATE_NO_STORE })
  })
  .post("/:id/writers", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const ownerUserId = actorOwnerId(actor)
    const rate = await checkRateLimit(c.env, "community:pageStateWrite", ownerUserId)
    if (!rate.allowed) return pageRateLimit(rate.retryAfterSec)
    const raw = await readBoundedJsonRequest(c.req.raw, 2048)
    const parsed = raw.ok ? grantWriterBodySchema.safeParse(raw.value) : null
    if (!parsed?.success) {
      return pageErr(400, "invalid_writer_handle", "A valid handle (name#NNNN) is required", PRIVATE_NO_STORE)
    }
    const db = getPrimaryDb(c.env.DB)
    const page = await queries.communityPage.getOwnedPage(db, c.req.param("id"), ownerUserId)
    if (!page) return pageErr(404, "page_not_found", "Page not found", PRIVATE_NO_STORE)
    if (actor.kind === "bot") {
      const mutAuth = await authorizeHouseholdBotPageMutation(db, page.id, actor.userId)
      if (!mutAuth.ok) return pageErr(403, "page_mutation_forbidden", mutAuth.error, PRIVATE_NO_STORE)
    }
    const target = await getActorEgress(c, db, actor.userId).resolvePageWriterHandle(
      parsed.data.handle,
      ownerUserId,
    )
    if (!target) {
      return pageErr(404, "page_writer_not_found", "User not found", PRIVATE_NO_STORE)
    }
    if (target.id === page.ownerUserId || target.ownerUserId === page.ownerUserId) {
      return pageErr(
        400,
        "page_writer_owner_self",
        "Page owner and household bots already have write access",
        PRIVATE_NO_STORE,
      )
    }
    const granted = await queries.communityPage.grantPageWriter(db, {
      pageId: page.id,
      userId: target.id,
      grantedBy: actor.userId,
    })
    if (!granted.ok) {
      return apiErrorResponse(
        409,
        "page_writer_limit_reached",
        "Page writer limit reached",
        { limit: queries.communityPage.PAGE_MAX_WRITERS },
        PRIVATE_NO_STORE,
      )
    }
    const writers = await loadProjectedPageWriters(c, db, page.id, actor.userId)
    const writer = writers.find((w) => w.userId === target.id)
    if (!writer) return pageErr(404, "page_writer_not_found", "User not found", PRIVATE_NO_STORE)
    return Response.json({ writer, writers }, { status: granted.created ? 201 : 200, headers: PRIVATE_NO_STORE })
  })
  .delete("/:id/writers/:userId", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const ownerUserId = actorOwnerId(actor)
    const rate = await checkRateLimit(c.env, "community:pageStateWrite", ownerUserId)
    if (!rate.allowed) return pageRateLimit(rate.retryAfterSec)
    const db = getPrimaryDb(c.env.DB)
    const page = await queries.communityPage.getOwnedPage(db, c.req.param("id"), ownerUserId)
    if (!page) return pageErr(404, "page_not_found", "Page not found", PRIVATE_NO_STORE)
    if (actor.kind === "bot") {
      const mutAuth = await authorizeHouseholdBotPageMutation(db, page.id, actor.userId)
      if (!mutAuth.ok) return pageErr(403, "page_mutation_forbidden", mutAuth.error, PRIVATE_NO_STORE)
    }
    const targetUserId = c.req.param("userId")
    const removed = await queries.communityPage.revokePageWriter(db, page.id, targetUserId)
    const writers = await loadProjectedPageWriters(c, db, page.id, actor.userId)
    return Response.json({ removed, writers }, { headers: PRIVATE_NO_STORE })
  })
