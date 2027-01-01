import { formatHandle, OwnerApprovalRequestError, readBoundedJsonRequest, WS_EVENTS } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type { Context } from "hono"
import { apiError } from "../middleware/api-error"
import { getPrimaryDb } from "../services/db"
import { broadcastToUserSafe } from "../services/fanout"
import { dispatchCommittedMessage } from "../services/message-dispatcher"
import type { ApiBotActor, ApiHumanActor, AppEnv } from "../types"
import {
  makeDispatchDeps,
  makeFanoutDeps,
  parseValidatedJsonBody,
  requireBotActor,
  type SafeParseSchema,
} from "./route-helpers"

function formatApprovalFailure(error: unknown, context: Record<string, unknown> = {}): Response {
  if (error instanceof OwnerApprovalRequestError) {
    return Response.json(
      { error: error.message, code: error.code, ...error.details, ...context },
      { status: error.status },
    )
  }
  throw error
}

export async function handleApprovalSubmit<
  TInput,
  TRow extends { id: string; channelId: string; messageId: string; status: string },
>(
  c: Context<AppEnv>,
  config: {
    maxBytes: number
    tooLargeError: string
    invalidProposalError: string
    schema: SafeParseSchema<TInput>
    beforeParse?: (rawValue: unknown) => Response | null
    formatIssueExtra?: (
      issue: { code?: string; path: ReadonlyArray<PropertyKey>; message: string } | undefined,
    ) => Record<string, unknown>
    getTargetChannelId?: (input: TInput) => string | undefined
    submit: (db: Database, actor: ApiBotActor, input: TInput) => Promise<{ row: TRow; isNew: boolean }>
    formatResponse: (row: TRow, dmRef: string | null) => Record<string, unknown>
  },
): Promise<Response> {
  const gate = requireBotActor(c.get("actor")!)
  if (!gate.ok) return gate.response
  const actor = gate.bot

  const raw = await readBoundedJsonRequest(c.req.raw, config.maxBytes)
  if (!raw.ok && raw.reason === "oversized") {
    return c.json({ error: config.tooLargeError, code: "REQUEST_TOO_LARGE" }, 413)
  }
  const rawValue = raw.ok ? raw.value : null
  const preCheck = config.beforeParse?.(rawValue)
  if (preCheck) return preCheck

  const parsed = config.schema.safeParse(rawValue)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const field = issue?.path.at(-1)
    return c.json(
      {
        error: issue?.message ?? config.invalidProposalError,
        code: field === "reason" && issue?.code === "too_small" ? "REASON_REQUIRED" : "INVALID_PROPOSAL",
        ...config.formatIssueExtra?.(issue),
        field,
      },
      400,
    )
  }

  const db = getPrimaryDb(c.env.DB)
  try {
    const result = await config.submit(db, actor, parsed.data)
    if (result.isNew) await dispatchCommittedMessage(makeDispatchDeps(c, db), result.row.messageId)
    const targetRef = config.getTargetChannelId?.(parsed.data)
      ? await queries.communityAgentInbox?.resolveUnreadNoticeChannel?.(
          db, { channelId: result.row.channelId }, actor.userId,
        )
      : null
    const owner = targetRef ? null : await queries.user.getUserPublic(db, actor.ownerUserId)
    const dmRef = targetRef ?? (owner ? `/.dm/${formatHandle(owner.name, owner.discriminator)}` : null)
    return c.json(config.formatResponse(result.row, dmRef), result.isNew ? 201 : 200)
  } catch (error) {
    return formatApprovalFailure(error)
  }
}

export async function handleApprovalDecision<
  TBody,
  TRow extends { channelId: string; messageId: string; status: string },
>(
  c: Context<AppEnv>,
  config: {
    schema: SafeParseSchema<TBody>
    noStore?: boolean
    awaitBroadcast?: boolean
    getCurrent: (db: Database, requestId: string, ownerId: string) => Promise<{ status: string } | null>
    execute: (
      c: Context<AppEnv>, db: Database, actor: ApiHumanActor, requestId: string, body: TBody,
    ) => Promise<
      | { row: TRow; changed: boolean; responseBody: Record<string, unknown>; wsUpdate?: Record<string, unknown> }
      | Response
    >
  },
): Promise<Response> {
  const actor = c.get("actor")!
  if (actor.kind !== "human" || actor.isBot) {
    return apiError(c, 403, "owner_decision_forbidden", "Only the human owner can decide")
  }
  const [body, bodyErr] = await parseValidatedJsonBody(c.req.raw, config.schema)
  if (bodyErr) return bodyErr

  const requestId = c.req.param("id") ?? ""
  const db = getPrimaryDb(c.env.DB)
  try {
    const outcome = await config.execute(c, db, actor, requestId, body)
    if (outcome instanceof Response) return outcome
    if (outcome.changed && outcome.wsUpdate) {
      const broadcast = broadcastToUserSafe(makeFanoutDeps(c, db), actor.userId, {
        type: WS_EVENTS.MESSAGE_UPDATED,
        channelId: outcome.row.channelId,
        messageId: outcome.row.messageId,
        ...outcome.wsUpdate,
      } as Parameters<typeof broadcastToUserSafe>[2])
      if (config.awaitBroadcast) await broadcast
      else void broadcast
    }
    return Response.json(outcome.responseBody, {
      status: 200,
      ...(config.noStore ? { headers: { "Cache-Control": "no-store" } } : {}),
    })
  } catch (error) {
    if (error instanceof OwnerApprovalRequestError) {
      const current = await config.getCurrent(db, requestId, actor.userId)
      return formatApprovalFailure(error, { requestId, ...(current ? { status: current.status } : {}) })
    }
    return formatApprovalFailure(error)
  }
}
