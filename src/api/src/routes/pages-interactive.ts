import {
  AlookPageKvQuerySchema, AlookPageKvWriteSchema, AlookPageSendSchema, AlookPageSourceSchema,
  buildAlookPageNotificationPrompt, formatHandle, isStaticHtmlPageType, readBoundedJsonRequest,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import {
  authorizeHouseholdBotPageMutation, resolvePageCreatorBot, resolvePageInteractiveAccess, type DocAccessActor,
} from "@alook/shared/doc-storage"
import { proxyPageLiveKv } from "@alook/shared/page-viewer"
import { Hono, type Context } from "hono"
import { requireCommunityActor, requireHumanAuth } from "../middleware/auth"
import { dispatchBotWebhookDelivery } from "../services/bot-webhook-crypto"
import { getDb, getPrimaryDb } from "../services/db"
import { checkRateLimit } from "../services/rate-limit"
import type { AppEnv } from "../types"

const NO_STORE = { "Cache-Control": "private, no-store" }
const NOTIFY_UNAVAILABLE = "Notifications are unavailable on this page"
const json = (body: unknown, status = 200, extra?: Record<string, string>) =>
  Response.json(body, { status, headers: extra ? { ...NO_STORE, ...extra } : NO_STORE })

async function resolveInteractivePage(c: Context<AppEnv>, db: Database, actor: DocAccessActor) {
  const src = AlookPageSourceSchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams))
  if (!src.success) return { error: json({ error: "Invalid Page source" }, 400) }
  const access = await resolvePageInteractiveAccess(
    db,
    c.req.param("id")!,
    actor,
    src.data.sourceMessageId,
  )
  return access
    ? { access, sourceMessageId: src.data.sourceMessageId }
    : { error: json({ error: "Page not found" }, 404) }
}

async function forwardLiveKvResponse(
  res: Response | null,
  extraFields?: (status: number, body: Record<string, unknown>) => Record<string, unknown> | undefined,
): Promise<Response> {
  if (!res) return json({ error: "Page host unavailable" }, 503)
  if (res.status === 401) {
    await res.body?.cancel?.().catch(() => {})
    return json({ error: "Page host unavailable" }, 503)
  }
  const retryAfter = res.headers.get("retry-after")
  const extraHeaders = retryAfter ? { "Retry-After": retryAfter } : undefined
  const raw = await res.json().catch(() => null)
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return json({ error: "Page host unavailable" }, res.status >= 500 ? res.status : 503, extraHeaders)
  }
  const body = raw as Record<string, unknown>
  const added = extraFields?.(res.status, body)
  return json(added ? { ...body, ...added } : body, res.status, extraHeaders)
}

export const pagesInteractiveRoutes = new Hono<AppEnv>()
  // 1-release rolling-upgrade compat shim for v26.12.3101/3102 daemons' local PII gate
  .get("/:id/state", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    if (actor.kind !== "bot") return json({ error: "Page not found" }, 404)
    const page = await queries.communityPage.getOwnedPage(
      getPrimaryDb(c.env.DB),
      c.req.param("id")!,
      actor.ownerUserId,
    )
    if (!page || !isStaticHtmlPageType(page.type)) return json({ error: "Page not found" }, 404)
    return json({
      pageId: page.id, title: page.title, state: {}, version: 0, updatedAt: null, updatedBy: null,
      canWrite: false, archiveAttachmentId: page.archiveAttachmentId,
    })
  })
  .get("/:id/kv", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const query = AlookPageKvQuerySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams))
    if (!query.success) return json({ error: "Invalid KV query" }, 400)
    const pageId = c.req.param("id")!
    const metaBot = query.data.meta === "1" && actor.kind === "bot"
    const readDb = metaBot ? null : getDb(c.env.DB)
    let page = readDb ? await queries.communityPage.getReadableResource(readDb, pageId, actor.userId) : null
    if (!page) {
      const primaryDb = getPrimaryDb(c.env.DB)
      if (primaryDb !== readDb) {
        page = await queries.communityPage.getReadableResource(primaryDb, pageId, actor.userId)
      }
    }
    if (!page || !isStaticHtmlPageType(page.type)) return json({ error: "Page not found" }, 404)
    const res = await proxyPageLiveKv(c.env, page.artifactId, { method: "GET", key: query.data.key })
    const includeMeta = metaBot && actor.ownerUserId === page.ownerUserId
    return forwardLiveKvResponse(
      res,
      includeMeta
        ? (status, body) => (status === 200 || (status === 403 && body.code === "NOT_LIVE")
            ? { title: page.title, archiveAttachmentId: page.archiveAttachmentId }
            : undefined)
        : undefined,
    )
  })
  .post("/:id/kv", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const ownerRateKey = actor.kind === "bot" ? actor.ownerUserId : actor.userId
    const rate = await checkRateLimit(c.env, "community:pageStateWrite", ownerRateKey)
    if (!rate.allowed) return json({ error: "Too many updates" }, 429, { "Retry-After": String(rate.retryAfterSec) })
    const raw = await readBoundedJsonRequest(c.req.raw, 16_384)
    const parsed = raw.ok ? AlookPageKvWriteSchema.safeParse(raw.value) : null
    if (!parsed?.success) return json({ error: "Invalid KV payload" }, 400)
    const db = getPrimaryDb(c.env.DB)
    const page = await queries.communityPage.getReadableResource(db, c.req.param("id")!, actor.userId)
    if (!page || !isStaticHtmlPageType(page.type)) return json({ error: "Page not found" }, 404)
    const isOwnerHousehold = actor.kind === "human"
      ? page.ownerUserId === actor.userId
      : page.ownerUserId === actor.ownerUserId
    if (!isOwnerHousehold) return json({ error: "Only the page owner can modify KV" }, 403)
    if (actor.kind === "bot") {
      const mutAuth = await authorizeHouseholdBotPageMutation(db, page.id, actor.userId)
      if (!mutAuth.ok) return json({ error: mutAuth.error }, 403)
    }
    const res = await proxyPageLiveKv(c.env, page.artifactId, { method: "POST", body: parsed.data })
    return forwardLiveKvResponse(res)
  })
  .post("/:id/send", requireHumanAuth(), async (c) => {
    const human = c.get("humanAuth")!
    const rate = await checkRateLimit(c.env, "community:pageSend", human.userId)
    if (!rate.allowed) return json({ error: "Too many messages from this page" }, 429, { "Retry-After": String(rate.retryAfterSec) })
    const raw = await readBoundedJsonRequest(c.req.raw, 4096)
    const parsed = raw.ok ? AlookPageSendSchema.safeParse(raw.value) : null
    if (!parsed?.success) return json({ error: "Message text is required" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const res = await resolveInteractivePage(c, db, { kind: "human", userId: human.userId })
    if ("error" in res) return res.error
    const { page } = res.access
    const bot = await resolvePageCreatorBot(db, res.access, human.userId)
    if (!bot) return json({ error: NOTIFY_UNAVAILABLE }, 403)

    const [actorUser] = await queries.user.getUsersByIdsInternal(db, [human.userId])
    const actorHandle = actorUser ? `@${formatHandle(actorUser.name, actorUser.discriminator)}` : human.userId
    const enqueued = await queries.communityBotPrivateInbox.enqueuePrivateInboxEvent(db, {
      ownerUserId: page.ownerUserId, botUserId: bot.id, sourceKind: "page", sourceId: page.id,
      sourceRefId: res.sourceMessageId ?? null,
      senderId: human.userId, senderLabel: actorHandle, chatLabel: page.title, eventType: "page.send",
      summary: `${actorHandle}: ${parsed.data.text}`.slice(0, 240), status: "pending", retentionLimit: 100,
      promptText: buildAlookPageNotificationPrompt({
        pageId: page.id, pageTitle: page.title, actorHandle,
        isOwner: human.userId === page.ownerUserId, text: parsed.data.text,
      }),
    })
    const dispatched = await dispatchBotWebhookDelivery(db, c.env, enqueued.event)
    return json({ delivered: dispatched.outcome === "dispatched", status: dispatched.outcome, eventId: dispatched.delivery.id })
  })
