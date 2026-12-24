import { COMMUNITY_RESOURCE_CONTRACT_VERSION, LOCAL_MACHINE_ID_HEADER, MAX_FORUM_TAG_LENGTH, requestedCommunityContract, requestsCommunityContract } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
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
  resolveChannelAccessRead,
  writeCommunityContractJson,
} from "../route-helpers"

const REF_PLACEHOLDER_ID = "resolve"
const LOCAL_MACHINE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

function parseLocalMachineIdHeader(headers: Headers): string | undefined {
  const raw = headers.get(LOCAL_MACHINE_ID_HEADER)?.trim()
  if (!raw || !LOCAL_MACHINE_ID_PATTERN.test(raw)) return undefined
  return raw
}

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
  .get("/:id/messages", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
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
      return c.json({ error: "missing channel id" }, 400)
    }

    const callerKind = actor.kind === "bot" ? "bot" : "human"
    const isHumanPagination =
      !isCliActor
      && actor.kind === "human"
      && !params.has("entry")
      && descriptor.id !== undefined

    let parsedWindow: ReturnType<typeof parseCommunityMessageWindow> | undefined
    let parsedTag: string | undefined
    let prefetchedTailRows: Awaited<ReturnType<typeof queries.communityMessage.listMessages>> | undefined
    let prefetchedSinceRows: Awaited<ReturnType<typeof queries.communityMessage.listMessagesSince>> | undefined
    let resolved: Awaited<ReturnType<typeof resolveMessageTarget>>

    if (isHumanPagination) {
      let windowValid = true
      try {
        parsedWindow = parseCommunityMessageWindow(params)
      } catch {
        windowValid = false
      }
      const rawTag = params.get("tag")
      const candidateTag = rawTag?.trim().toLowerCase()
      const tagValid =
        rawTag === null || (Boolean(candidateTag) && candidateTag!.length <= MAX_FORUM_TAG_LENGTH)
      const canBatchPrefetch =
        windowValid
        && tagValid
        && !parsedWindow!.anchorId
        && parsedWindow!.anchorSeq === undefined
        && typeof db.batch === "function"
        && typeof queries.communityMessage?.batchPrefetchChannelAuthAndMessages === "function"
      if (canBatchPrefetch) {
        parsedTag = candidateTag
        const prefetched = await withD1Retry(
          () =>
            queries.communityMessage.batchPrefetchChannelAuthAndMessages(db, {
              accountId: actor.userId,
              channelId: descriptor.id!,
              cursor: parsedWindow!.cursor,
              since: parsedWindow!.since,
              pageSize: parsedWindow!.pageSize,
              tag: parsedTag,
            }),
          { route: "community/messages:auth-and-page" },
        )
        resolved = await resolveMessageTarget(db, actor.userId, descriptor, callerKind, "read", {
          prefetchedKernelRes: prefetched.kernelRes,
        })
        if (resolved.ok && prefetched.rows) {
          if (parsedWindow!.since) prefetchedSinceRows = prefetched.rows
          else prefetchedTailRows = prefetched.rows
        }
      } else {
        parsedWindow = undefined
        parsedTag = undefined
        resolved = await resolveMessageTarget(db, actor.userId, descriptor, callerKind, "read")
      }
    } else {
      resolved = await resolveMessageTarget(
        db,
        actor.userId,
        descriptor,
        callerKind,
        "read",
        params.get("entry") === "1" ? { computeCanSend: true } : undefined,
      )
    }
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
      return c.json({ error: "entry requires current human resource contract" }, 400)
    }

    if (isCliActor && !requestsCommunityContract(c.req.raw.headers)) {
      const before = parseStrictIntParam(params.get("before"), 0)
      if (!before.ok) return c.json({ error: "invalid before parameter" }, 400)
      const after = parseStrictIntParam(params.get("after"), 0)
      if (!after.ok) return c.json({ error: "invalid after parameter" }, 400)
      const around = parseStrictIntParam(params.get("around"), 0)
      if (!around.ok) return c.json({ error: "invalid around parameter" }, 400)
      const limit = parseStrictIntParam(params.get("limit"), 1)
      if (!limit.ok) return c.json({ error: "invalid limit parameter" }, 400)

      const { items, hasMore, latestSeq } = await queries.communityAgentInbox.listMessagesBySeq(
        db,
        { channelId },
        {
          before: before.value,
          after: after.value,
          around: around.value,
          limit: limit.value,
        },
      )
      const messages = await queries.communityAgentInbox.toAgentMessages(db, items, actor.userId)
      return c.json({
        items: messages,
        hasMore,
        ...(latestSeq !== undefined ? { latestSeq } : {}),
      })
    }

    const userId = actor.userId
    let window = parsedWindow
    let tag = parsedTag
    if (!window) {
      try {
        window = parseCommunityMessageWindow(params)
      } catch (error) {
        return c.json(
          { error: error instanceof Error ? error.message : "invalid message window" },
          400,
        )
      }
      const rawTag = params.get("tag")
      tag = rawTag?.trim().toLowerCase()
      if (rawTag !== null && !tag) return c.json({ error: "tag must not be empty" }, 400)
      if (tag && tag.length > MAX_FORUM_TAG_LENGTH) {
        return c.json({ error: `tag must be ≤ ${MAX_FORUM_TAG_LENGTH} characters` }, 400)
      }
    }

    const includeRefs = params.get("includeRefs") === "1"

    if (params.get("entry") === "1") {
      const boundary = params.get("newAfterSeq")
      const newAfterSeq = boundary === null ? undefined : Number(boundary)
      if (
        boundary !== null
        && (!/^(0|[1-9]\d*)$/.test(boundary) || !Number.isSafeInteger(newAfterSeq))
      ) {
        return c.json({ error: "invalid New snapshot" }, 400)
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
      ...(prefetchedTailRows ? { prefetchedTailRows } : {}),
      ...(prefetchedSinceRows ? { prefetchedSinceRows } : {}),
    })
    if (!result.ok) {
      return Response.json({ error: result.error, details: result.details }, { status: result.status })
    }
    return writeCommunityContractJson(
      communityMessagesReadFromPage(channelId, result.page, COMMUNITY_RESOURCE_CONTRACT_VERSION),
      COMMUNITY_RESOURCE_CONTRACT_VERSION,
    )
  })
  .post("/:id/messages", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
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
    if (actor.kind === "work_thread_machine") {
      const pathId = c.req.param("id")
      if (pathId && pathId !== REF_PLACEHOLDER_ID) {
        const isTargetWorkThread =
          pathId === actor.workThreadId
          || Boolean(
            await withD1Retry(
              () => queries.communityWorkThread.getWorkThreadByChannelId(db, pathId),
              { route: "community/messages:work-thread-path-guard" },
            ),
          )
        if (isTargetWorkThread) {
          return c.json(
            {
              error: "cannot send message to a work thread via CLI; reply directly in your thread instead",
              code: "work_thread_send_forbidden",
            },
            403,
          )
        }
      }
      return handleBotSend(sendDeps, actor.userId, raw, {
        ...(localMachineId ? { localMachineId } : {}),
        authorKind: "human",
        requireAlignment: false,
        workThreadActor: actor,
      })
    }
    const pathId = c.req.param("id")
    if (!pathId || pathId === REF_PLACEHOLDER_ID) {
      return c.json({ error: "missing channel id" }, 400)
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
  .get("/:id/messages/seq/:seq", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const actor = c.get("actor")!
    const seqStr = c.req.param("seq")
    if (typeof seqStr !== "string") return c.json({ error: "invalid_params" }, 400)

    const seq = /^[1-9]\d*$/.test(seqStr) ? Number(seqStr) : NaN
    if (!Number.isSafeInteger(seq)) return c.json({ error: "invalid_seq" }, 400)

    const db = getDb(c.env.DB)
    const userId = actor.userId

    let channelId: string
    const refParam = new URL(c.req.url).searchParams.get("ref")
    if ((actor.kind === "bot" || actor.kind === "work_thread_machine") && refParam) {
      const resolved = await resolveTargetForMember(db, userId, refParam, {
        createDmIfMissing: false,
        createThreadIfMissing: false,
        callerKind: actor.kind === "bot" ? "bot" : "human",
      })
      if ("error" in resolved) return Response.json({ error: resolved.message }, { status: resolved.error })
      channelId = resolved.channelId
    } else {
      const pathId = c.req.param("id")
      if (typeof pathId !== "string" || !pathId || pathId === REF_PLACEHOLDER_ID) {
        return c.json({ error: "missing channel id" }, 400)
      }
      channelId = pathId
    }

    const access = await requireMessageSurfaceAccess(db, channelId, userId)
    if (!access.ok) return c.json({ error: access.error }, access.status)

    const message = await queries.communityMessage.getMessageByChannelAndSeq(db, { channelId }, seq)
    if (!message) return c.json({ error: "not_found" }, 404)

    return c.json({ id: message.id })
  })
  .get("/:id/messages/tags", requireHumanAuth(), async (c) => {
    const [ctx, err] = await resolveChannelAccessRead(c)
    if (err) return err
    const tags = await queries.communityMessageTag.listDistinctTagsForChannel(ctx.db, ctx.channelId)
    return c.json({ tags })
  })
