import { zValidator } from "@hono/zod-validator"
import type { Context } from "hono"
import { HTTPException } from "hono/http-exception"
import * as v4 from "zod/v4/core"

const JSON_MEDIA_TYPE_RE = /^application\/([\w.-]+\+)?json$/i

interface ValidationErrorBody {
  error: string
  code: string
  details?: string[]
}

export function formatZodIssues(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }>): string[] {
  return issues.map((issue) => `${issue.path.map(String).join(".")}: ${issue.message}`)
}

function validationErrorHook(
  result:
    | { success: true; data: unknown }
    | { success: false; error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> } },
  c: Context,
) {
  if (!result.success) {
    return c.json<ValidationErrorBody, 400>(
      { error: "validation error", code: "validation_error", details: formatZodIssues(result.error.issues) },
      400,
    )
  }
}

export function validateJson<T extends v4.$ZodType>(schema: T) {
  const inner = zValidator("json", schema, validationErrorHook)
  const middleware: typeof inner = async (c, next) => {
    const mediaType = c.req.header("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
    if (!JSON_MEDIA_TYPE_RE.test(mediaType)) {
      let raw: unknown
      try {
        raw = await c.req.json()
      } catch {
        return c.json<ValidationErrorBody, 400>({ error: "invalid request body", code: "invalid_request_body" }, 400)
      }
      const parsed = await v4.safeParseAsync(schema, raw)
      if (!parsed.success) {
        return c.json<ValidationErrorBody, 400>(
          { error: "validation error", code: "validation_error", details: formatZodIssues(parsed.error.issues) },
          400,
        )
      }
      c.req.addValidatedData("json", parsed.data as never)
      return await next()
    }
    try {
      return await inner(c, next)
    } catch (err) {
      if (err instanceof HTTPException && err.status === 400) {
        return c.json<ValidationErrorBody, 400>({ error: "invalid request body", code: "invalid_request_body" }, 400)
      }
      throw err
    }
  }
  return middleware
}

export function validateQuery<T extends v4.$ZodType>(schema: T) {
  return zValidator("query", schema, validationErrorHook)
}
