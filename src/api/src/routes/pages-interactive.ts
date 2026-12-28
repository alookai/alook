import {
  ALOOK_PAGE_STATE_MAX_BYTES, AlookPageSendSchema, AlookPageSourceSchema, AlookPageStateWriteSchema,
  PageStateDepthError, WS_EVENTS, applyJsonMergePatch, buildAlookPageNotificationPrompt, formatHandle,
  readBoundedJsonRequest, sanitizePageStateRecord, utf8ByteLength,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { resolvePageCreatorBot, resolvePageInteractiveAccess, type DocAccessActor } from "@alook/shared/doc-storage"
import { Hono, type Context } from "hono"
import { requireCommunityActor, requireHumanAuth } from "../middleware/auth"
import { dispatchBotWebhookDelivery } from "../services/bot-webhook-crypto"
import { getPrimaryDb } from "../services/db"
import { fanOutToUsers, trackLifetime } from "../services/fanout"
import { checkRateLimit } from "../services/rate-limit"
import type { AppEnv } from "../types"
import { makeFanoutDeps } from "./route-helpers"

const NO_STORE = { "Cache-Control": "private, no-store" }
const NOTIFY_UNAVAILABLE = "Notifications are unavailable on this page"
const json = (body: unknown, status = 200, extra?: Record<string, string>) =>
  Response.json(body, { status, headers: extra ? { ...NO_STORE, ...extra } : NO_STORE })

export function parseStoredPageState(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {}
  return {}
}

function conflictJson(pageId: string, latest: Awaited<ReturnType<typeof queries.communityPage.getPageState>>) {
  const version = latest?.version ?? 0
  return json({
    error: "Page was updated by someone else",
    code: "STATE_VERSION_CONFLICT" as const,
    hint: `Re-read current state (version ${version}) with \`page state get --id ${pageId}\` (or inspect \`current\`), merge your changes, and retry with \`--base-version ${version}\`.`,
    current: { state: parseStoredPageState(latest?.stateJson), version, updatedAt: latest?.updatedAt ?? null, updatedBy: latest?.updatedBy ?? null },
  }, 409)
}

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

function fanOutPageStateToBrowsers(
  c: Context<AppEnv>,
  db: Database,
  page: { id: string; ownerUserId: string },
  row: { version: number; updatedAt: string },
) {
  const deps = makeFanoutDeps(c, db)
  trackLifetime(deps, (async () => {
    const channelIds = await queries.communityPage.listPageLinkedChannelIds(
      db,
      page.id,
      page.ownerUserId,
      20,
    )
    const recipients = new Set<string>([page.ownerUserId])
    if (channelIds.length > 0) {
      const channelUsers = await queries.communityMembersResolver
        .resolveChannelsContentRecipientUserIdsBatch(db, channelIds)
        .catch(() => [] as string[])
      for (const uid of channelUsers) recipients.add(uid)
    }
    const humanIds = (await queries.user.getUsersByIdsInternal(db, [...recipients]))
      .filter((u) => !u.isBot && !u.deletedAt)
      .map((u) => u.id)
    if (humanIds.length > 0) {
      await fanOutToUsers(deps, humanIds, {
        type: WS_EVENTS.PAGE_STATE_UPDATED,
        pageId: page.id,
        version: row.version,
        updatedAt: row.updatedAt,
      })
    }
  })())
}

export const pagesInteractiveRoutes = new Hono<AppEnv>()
  .get("/:id/state", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const db = getPrimaryDb(c.env.DB)
    const res = await resolveInteractivePage(c, db, actor)
    if ("error" in res) return res.error
    const { page, canWrite, isHousehold } = res.access
    const row = await queries.communityPage.getPageState(db, page.id)
    return json({
      pageId: page.id,
      title: page.title,
      state: parseStoredPageState(row?.stateJson),
      version: row?.version ?? 0,
      updatedAt: row?.updatedAt ?? null,
      updatedBy: row?.updatedBy ?? null,
      canWrite,
      ...(actor.kind === "bot" && isHousehold
        ? { archiveAttachmentId: page.archiveAttachmentId }
        : {}),
    })
  })
  .put("/:id/state", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const rate = await checkRateLimit(c.env, "community:pageStateWrite", actor.userId)
    if (!rate.allowed) return json({ error: "Too many updates" }, 429, { "Retry-After": String(rate.retryAfterSec) })
    const raw = await readBoundedJsonRequest(c.req.raw, ALOOK_PAGE_STATE_MAX_BYTES + 4096)
    const parsed = raw.ok ? AlookPageStateWriteSchema.safeParse(raw.value) : null
    if (!parsed?.success) return json({ error: "Invalid state update" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const res = await resolveInteractivePage(c, db, actor)
    if ("error" in res) return res.error
    const { page, canWrite } = res.access
    if (!canWrite) return json({ error: res.access.writeDeniedError ?? "This page is view only" }, 403)

    const currentRow = await queries.communityPage.getPageState(db, page.id)
    if ((currentRow?.version ?? 0) !== parsed.data.baseVersion) return conflictJson(page.id, currentRow)

    let nextState: Record<string, unknown>
    try {
      nextState = parsed.data.replace
        ? sanitizePageStateRecord(parsed.data.state!)
        : applyJsonMergePatch(parseStoredPageState(currentRow?.stateJson), parsed.data.patch!)
    } catch (e) {
      if (e instanceof PageStateDepthError) return json({ error: e.message }, 400)
      throw e
    }
    const serialized = JSON.stringify(nextState)
    if (utf8ByteLength(serialized) > ALOOK_PAGE_STATE_MAX_BYTES) return json({ error: "Page data exceeds 64 KiB limit" }, 400)
    const written = await queries.communityPage.writePageStateCas(db, {
      pageId: page.id, baseVersion: parsed.data.baseVersion, stateJson: serialized, updatedAt: new Date().toISOString(), updatedBy: actor.userId,
    })
    if (!written) return conflictJson(page.id, await queries.communityPage.getPageState(db, page.id))
    fanOutPageStateToBrowsers(c, db, page, written)
    return json({ pageId: page.id, state: nextState, version: written.version, updatedAt: written.updatedAt, updatedBy: written.updatedBy })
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

    const [[actorUser], stateRow] = await Promise.all([
      queries.user.getUsersByIdsInternal(db, [human.userId]),
      queries.communityPage.getPageState(db, page.id),
    ])
    const actorHandle = actorUser ? `@${formatHandle(actorUser.name, actorUser.discriminator)}` : human.userId
    const enqueued = await queries.communityBotPrivateInbox.enqueuePrivateInboxEvent(db, {
      ownerUserId: page.ownerUserId, botUserId: bot.id, sourceKind: "page", sourceId: page.id,
      sourceRefId: res.sourceMessageId ?? null,
      senderId: human.userId, senderLabel: actorHandle, chatLabel: page.title, eventType: "page.send",
      summary: `${actorHandle}: ${parsed.data.text}`.slice(0, 240), status: "pending", retentionLimit: 100,
      promptText: buildAlookPageNotificationPrompt({
        pageId: page.id, pageTitle: page.title, actorHandle,
        isOwner: human.userId === page.ownerUserId, stateVersion: stateRow?.version ?? 0, text: parsed.data.text,
      }),
    })
    const dispatched = await dispatchBotWebhookDelivery(db, c.env, enqueued.event)
    return json({ delivered: dispatched.outcome === "dispatched", status: dispatched.outcome, eventId: dispatched.delivery.id })
  })
