import {
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  MAX_FORUM_TAG_LENGTH,
  requestedCommunityContract,
  requestsCommunityContract,
} from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { isAgentActor, requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { readCommunityConversationEntry } from "../../services/conversation-entry"
import { getDb, getPrimaryDb } from "../../services/db"
import { handleBotSend, handleHumanSend } from "../../services/message-send"
import {
  communityMessagesReadFromPage,
  parseCommunityMessageWindow,
  readCommunityMessageWindow,
} from "../../services/message-window"
import { requireMessageSurfaceAccess } from "../../services/permissions"
import { resolveMessageTarget, resolveTargetForMember } from "../../services/resolve-ref"
import type { AppEnv } from "../../types"
import {
  makeMessageSendDeps,
  parseJsonBody,
  parseLocalMachineIdHeader,
  resolveChannelAccessRead,
  writeCommunityContractJson,
} from "../route-helpers"

const REF_PLACEHOLDER_ID = "resolve"

function parseStrictIntParam(
  raw: string | null,
  min: 0 | 1,
): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === null) return { ok: true, value: undefined }
  const pattern = min === 1 ? /^[1-9]\d*$/ : /^(0|[1-9]\d*)$/
  if (!pattern.test(raw)) return { ok: false }
  const n = Number(raw)
  return Number.isSafeInteger(n) ? { ok: true, value: n } : { ok: false }
}

export const channelMessagesRoutes = new Hono<AppEnv>()
  .get("/:id/messages", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const isCliActor = isAgentActor(actor)
    const db = getDb(c.env.DB)
    const params = new URL(c.req.url).searchParams
    const pathId = c.req.param("id")

    const refParam = params.get("ref")
    const descriptor =
      isCliActor && refParam
        ? { ref: refParam }
        : { id: pathId === REF_PLACEHOLDER_ID ? "" : (pathId ?? "") }
    if (descriptor.id !== undefined && !descriptor.id) {
      return apiError(c, 400, "invalid_request", "missing channel id")
    }

    const callerKind = actor.kind === "bot" ? "bot" : "human"
    const resolved = await resolveMessageTarget(
      db,
      actor.userId,
      descriptor,
      callerKind,
      "read",
      params.get("entry") === "1" ? { computeCanSend: true } : undefined,
    )
    if (!resolved.ok) {
      return Response.json(
        { error: resolved.error, ...(resolved.hint ? { hint: resolved.hint } : {}) },
        { status: resolved.status },
      )
    }
    const channelId = resolved.value.target.channelId
    if (
      params.has("entry")
      && (params.get("entry") !== "1"
        || actor.kind !== "human"
        || requestedCommunityContract(c.req.raw.headers) !== COMMUNITY_RESOURCE_CONTRACT_VERSION)
    ) {
      return apiError(c, 400, "invalid_request", "entry requires current human resource contract")
    }

    if (isCliActor && !requestsCommunityContract(c.req.raw.headers)) {
      const before = parseStrictIntParam(params.get("before"), 0)
      if (!before.ok) return apiError(c, 400, "invalid_request", "invalid before parameter")
      const after = parseStrictIntParam(params.get("after"), 0)
      if (!after.ok) return apiError(c, 400, "invalid_request", "invalid after parameter")
      const around = parseStrictIntParam(params.get("around"), 0)
      if (!around.ok) return apiError(c, 400, "invalid_request", "invalid around parameter")
      const limit = parseStrictIntParam(params.get("limit"), 1)
      if (!limit.ok) return apiError(c, 400, "invalid_request", "invalid limit parameter")

      const { items, hasMore, latestSeq } = await withD1Retry(
        () =>
          queries.communityAgentInbox.listMessagesBySeq(
            db,
            { channelId },
            {
              before: before.value,
              after: after.value,
              around: around.value,
              limit: limit.value,
            },
          ),
        { route: "community/channels/messages:list-by-seq" },
      )
      const messages = await withD1Retry(
        () =>
          queries.communityAgentInbox.toAgentMessages(
            db,
            items,
            actor.userId,
            undefined,
            actor.kind === "bot" ? { botOwnerId: actor.ownerUserId } : undefined,
          ),
        { route: "community/channels/messages:to-agent-messages" },
      )
      return c.json({
        items: messages,
        hasMore,
        ...(latestSeq !== undefined ? { latestSeq } : {}),
      })
    }

    const userId = actor.userId
    let window
    try {
      window = parseCommunityMessageWindow(params)
    } catch (error) {
      return apiError(
        c,
        400,
        "invalid_request",
        error instanceof Error ? error.message : "invalid message window",
      )
    }
    const rawTag = params.get("tag")
    const tag = rawTag?.trim().toLowerCase()
    if (rawTag !== null && !tag) {
      return apiError(c, 400, "forum_tag_required", "tag must not be empty")
    }
    if (tag && tag.length > MAX_FORUM_TAG_LENGTH) {
      return apiError(
        c,
        400,
        "forum_tag_too_long",
        `tag must be ≤ ${MAX_FORUM_TAG_LENGTH} characters`,
        { max: MAX_FORUM_TAG_LENGTH },
      )
    }

    const includeRefs = params.get("includeRefs") === "1"

    if (params.get("entry") === "1") {
      const boundary = params.get("newAfterSeq")
      const newAfterSeq = boundary === null ? undefined : Number(boundary)
      if (
        boundary !== null
        && (!/^(0|[1-9]\d*)$/.test(boundary) || !Number.isSafeInteger(newAfterSeq))
      ) {
        return apiError(c, 400, "invalid_request", "invalid New snapshot")
      }
      const result = await readCommunityConversationEntry(db, {
        viewerId: userId,
        target: resolved.value,
        window,
        tag,
        preferTail: params.get("window") === "tail",
        newAfterSeq,
        includeRefs,
      })
      if (!result.ok) {
        return Response.json(
          { error: result.error, ...(result.details ? { details: result.details } : {}) },
          { status: result.status },
        )
      }
      return writeCommunityContractJson(result.entry, COMMUNITY_RESOURCE_CONTRACT_VERSION)
    }

    const result = await readCommunityMessageWindow(db, {
      viewerId: userId,
      target: resolved.value,
      window,
      tag,
      contract: COMMUNITY_RESOURCE_CONTRACT_VERSION,
      includeRefs,
    })
    if (!result.ok) {
      return Response.json({ error: result.error, details: result.details }, { status: result.status })
    }
    return writeCommunityContractJson(
      communityMessagesReadFromPage(channelId, result.page, COMMUNITY_RESOURCE_CONTRACT_VERSION),
      COMMUNITY_RESOURCE_CONTRACT_VERSION,
    )
  })
  .post("/:id/messages", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const db = getPrimaryDb(c.env.DB)

    const [raw, bodyErr] = await parseJsonBody<unknown>(c.req.raw)
    if (bodyErr) return bodyErr

    const sendDeps = makeMessageSendDeps(c, db)
    const localMachineId = parseLocalMachineIdHeader(c.req.raw.headers)
    if (actor.kind === "bot") {
      return handleBotSend(sendDeps, actor.userId, raw, {
        ownerUserId: actor.ownerUserId,
        ...(localMachineId
          ? {
              localMachineId,
              verifiedBotBinding: { machineId: actor.machineId, isActive: actor.isActive },
            }
          : {}),
      })
    }
    const pathId = c.req.param("id")
    if (!pathId || pathId === REF_PLACEHOLDER_ID) {
      return apiError(c, 400, "invalid_request", "missing channel id")
    }
    if (
      actor.isSdk === true
      && raw !== null
      && typeof raw === "object"
      && !Array.isArray(raw)
      && (raw as { page?: unknown }).page !== undefined
    ) {
      return apiError(
        c,
        403,
        "page_share_requires_session",
        "forbidden: page sharing requires sign-in session",
      )
    }
    return handleHumanSend(
      sendDeps,
      actor.userId,
      { id: pathId },
      raw,
      COMMUNITY_RESOURCE_CONTRACT_VERSION,
      localMachineId ? { localMachineId } : undefined,
    )
  })
  .get("/:id/messages/seq/:seq", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const seqStr = c.req.param("seq")
    if (typeof seqStr !== "string") return apiError(c, 400, "invalid_params", "invalid_params")

    const seq = /^[1-9]\d*$/.test(seqStr) ? Number(seqStr) : NaN
    if (!Number.isSafeInteger(seq)) return apiError(c, 400, "invalid_seq", "invalid_seq")

    const db = getDb(c.env.DB)
    const userId = actor.userId

    let channelId: string
    const refParam = new URL(c.req.url).searchParams.get("ref")
    if (actor.kind === "bot" && refParam) {
      const resolved = await resolveTargetForMember(db, userId, refParam, {
        createDmIfMissing: false,
        createThreadIfMissing: false,
        callerKind: "bot",
      })
      if ("error" in resolved) return Response.json({ error: resolved.message }, { status: resolved.error })
      channelId = resolved.channelId
    } else {
      const pathId = c.req.param("id")
      if (typeof pathId !== "string" || !pathId || pathId === REF_PLACEHOLDER_ID) {
        return apiError(c, 400, "invalid_request", "missing channel id")
      }
      channelId = pathId
    }

    const access = await requireMessageSurfaceAccess(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const message = await withD1Retry(
      () => queries.communityMessage.getMessageByChannelAndSeq(db, { channelId }, seq),
      { route: "community/channels/messages:by-seq" },
    )
    if (!message) return apiError(c, 404, "message_not_found", "not_found")

    return c.json({ id: message.id })
  })
  .get("/:id/messages/tags", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveChannelAccessRead(c)
    if (err) return err
    const tags = await withD1Retry(
      () => queries.communityMessageTag.listDistinctTagsForChannel(ctx.db, ctx.channelId),
      { route: "community/channels/messages:tags" },
    )
    return c.json({ tags })
  })
