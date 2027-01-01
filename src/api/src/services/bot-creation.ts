import { CommunityBotCreateRequestSchema, requiresExplicitModel } from "@alook/shared"
import { apiErrorResponse } from "./api-error"
import { createBotFromValidatedBody } from "./bot-lifecycle"
import type { ApiExecutionContextLike } from "./broadcast"
import { getPrimaryDb } from "./db"
import type { ApiWsDoEnv } from "./ws-do-client"

export interface ApiResourceCreationContext {
  env: ApiWsDoEnv & { DB: D1Database }
  executionCtx?: ApiExecutionContextLike
  userId: string
  beforeCreate?: () => Promise<Response | null>
}

export async function parseJsonWithSchema<T>(
  req: Request,
  schema: { parse(data: unknown): T },
): Promise<[T, null] | [null, Response]> {
  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return [null, apiErrorResponse(400, "invalid_request_body", "invalid request body")]
  }
  try {
    return [schema.parse(raw), null]
  } catch (err: unknown) {
    const e = err as Record<string, unknown>
    const issues = (e.issues ?? e.errors ?? []) as Array<{
      path: Array<string | number>
      message: string
    }>
    return [
      null,
      Response.json(
        {
          error: "validation error",
          code: "validation_error",
          details: issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
        },
        { status: 400 },
      ),
    ]
  }
}

export async function createBotForUser(
  req: Request,
  ctx: ApiResourceCreationContext,
): Promise<Response> {
  const [body, err] = await parseJsonWithSchema(req, CommunityBotCreateRequestSchema)
  if (err) return err
  if (requiresExplicitModel(body.runtime) && !body.model?.trim()) {
    return apiErrorResponse(400, "bot_model_required", "Choose a model before saving")
  }

  const denied = await ctx.beforeCreate?.()
  if (denied) return denied

  return createBotFromValidatedBody(ctx.env, getPrimaryDb(ctx.env.DB), ctx.userId, body, {
    executionCtx: ctx.executionCtx,
  })
}
