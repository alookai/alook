import { z } from "zod"

export const BOT_WEBHOOK_PAYLOAD_FILTER_MAX_RULES = 16
export const BOT_WEBHOOK_PAYLOAD_FILTER_MAX_DEPTH = 8
export const BOT_WEBHOOK_PAYLOAD_FILTER_PATH_MAX_LENGTH = 128
export const BOT_WEBHOOK_PAYLOAD_FILTER_VALUE_MAX_LENGTH = 256
export const BOT_WEBHOOK_PAYLOAD_FILTER_MAX_LIST_ITEMS = 32
export const BOT_WEBHOOK_PAYLOAD_FILTER_MAX_ARRAY_SCAN = 64
export const BOT_WEBHOOK_COALESCE_MIN_WINDOW_SEC = 10
export const BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC = 3600

export const BOT_WEBHOOK_PAYLOAD_FILTER_OPERATORS = [
  "eq",
  "neq",
  "in",
  "not_in",
  "contains",
  "exists",
] as const
export type BotWebhookPayloadFilterOperator =
  (typeof BOT_WEBHOOK_PAYLOAD_FILTER_OPERATORS)[number]

const PATH_SEGMENT_RE = /^[a-zA-Z0-9_-]+$/
const CANONICAL_ARRAY_INDEX_RE = /^(?:0|[1-9]\d*)$/
const FORBIDDEN_PATH_SEGMENTS = new Set(["__proto__", "constructor", "prototype"])

export const BotWebhookPayloadPathSchema = z
  .string()
  .trim()
  .min(1, "Field path is required")
  .max(
    BOT_WEBHOOK_PAYLOAD_FILTER_PATH_MAX_LENGTH,
    `Field path must be at most ${BOT_WEBHOOK_PAYLOAD_FILTER_PATH_MAX_LENGTH} characters`,
  )
  .superRefine((path, ctx) => {
    const segments = path.split(".")
    if (segments.length > BOT_WEBHOOK_PAYLOAD_FILTER_MAX_DEPTH) {
      ctx.addIssue({
        code: "custom",
        message: `Field path depth cannot exceed ${BOT_WEBHOOK_PAYLOAD_FILTER_MAX_DEPTH} segments`,
      })
      return
    }
    for (const seg of segments) {
      if (!PATH_SEGMENT_RE.test(seg)) {
        ctx.addIssue({
          code: "custom",
          message: "Field path segments must contain only letters, digits, _, and -",
        })
        return
      }
      if (FORBIDDEN_PATH_SEGMENTS.has(seg)) {
        ctx.addIssue({
          code: "custom",
          message: `Field path segment "${seg}" is forbidden`,
        })
        return
      }
    }
  })

export const BotWebhookPayloadScalarSchema = z.union([
  z.string().max(BOT_WEBHOOK_PAYLOAD_FILTER_VALUE_MAX_LENGTH),
  z.number(),
  z.boolean(),
])
export type BotWebhookPayloadScalar = z.infer<typeof BotWebhookPayloadScalarSchema>

export const BotWebhookPayloadFilterRuleSchema = z.discriminatedUnion("op", [
  z.strictObject({
    path: BotWebhookPayloadPathSchema,
    op: z.literal("eq"),
    value: BotWebhookPayloadScalarSchema,
  }),
  z.strictObject({
    path: BotWebhookPayloadPathSchema,
    op: z.literal("neq"),
    value: BotWebhookPayloadScalarSchema,
  }),
  z.strictObject({
    path: BotWebhookPayloadPathSchema,
    op: z.literal("in"),
    value: z
      .array(BotWebhookPayloadScalarSchema)
      .min(1, "Value list must contain at least 1 item")
      .max(BOT_WEBHOOK_PAYLOAD_FILTER_MAX_LIST_ITEMS),
  }),
  z.strictObject({
    path: BotWebhookPayloadPathSchema,
    op: z.literal("not_in"),
    value: z
      .array(BotWebhookPayloadScalarSchema)
      .min(1, "Value list must contain at least 1 item")
      .max(BOT_WEBHOOK_PAYLOAD_FILTER_MAX_LIST_ITEMS),
  }),
  z.strictObject({
    path: BotWebhookPayloadPathSchema,
    op: z.literal("contains"),
    value: z.string().min(1, "Contains value cannot be empty").max(BOT_WEBHOOK_PAYLOAD_FILTER_VALUE_MAX_LENGTH),
  }),
  z.strictObject({
    path: BotWebhookPayloadPathSchema,
    op: z.literal("exists"),
    value: z.boolean().default(true),
  }),
])
export type BotWebhookPayloadFilterRule = z.infer<typeof BotWebhookPayloadFilterRuleSchema>

export const BotWebhookPayloadFilterSchema = z.strictObject({
  match: z.enum(["all", "any"]).default("all"),
  rules: z
    .array(BotWebhookPayloadFilterRuleSchema)
    .min(1, "At least one filter rule is required")
    .max(BOT_WEBHOOK_PAYLOAD_FILTER_MAX_RULES),
})
export type BotWebhookPayloadFilter = z.infer<typeof BotWebhookPayloadFilterSchema>

export const BotWebhookCoalesceSchema = z.strictObject({
  windowSec: z
    .number()
    .int()
    .min(BOT_WEBHOOK_COALESCE_MIN_WINDOW_SEC)
    .max(BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC),
  keyPath: BotWebhookPayloadPathSchema.nullable().optional(),
})
export type BotWebhookCoalesce = z.infer<typeof BotWebhookCoalesceSchema>

export const BotWebhookRuntimeConfigSchema = z.object({
  payloadFilter: BotWebhookPayloadFilterSchema.nullable().optional(),
  coalesce: BotWebhookCoalesceSchema.nullable().optional(),
})
export type BotWebhookRuntimeConfig = {
  payloadFilter: BotWebhookPayloadFilter | null
  coalesce: BotWebhookCoalesce | null
}

export function parseBotWebhookRuntimeConfig(
  raw: string | null | undefined,
): BotWebhookRuntimeConfig {
  if (!raw) return { payloadFilter: null, coalesce: null }
  try {
    const parsed = BotWebhookRuntimeConfigSchema.safeParse(JSON.parse(raw))
    if (parsed.success) {
      return {
        payloadFilter: parsed.data.payloadFilter ?? null,
        coalesce: parsed.data.coalesce ?? null,
      }
    }
  } catch {
    // Fall back to empty runtime config on malformed JSON.
  }
  return { payloadFilter: null, coalesce: null }
}

function isComparablePrimitive(value: unknown): value is BotWebhookPayloadScalar {
  return (
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    typeof value === "boolean"
  )
}

function normalizePrimitive(value: BotWebhookPayloadScalar): string {
  return String(value).toLowerCase()
}

export function resolvePayloadPath(payload: unknown, path: string): unknown {
  if (payload === null || typeof payload !== "object") return undefined
  const segments = path.split(".")
  if (segments.length === 0 || segments.length > BOT_WEBHOOK_PAYLOAD_FILTER_MAX_DEPTH) {
    return undefined
  }
  let current: unknown = payload
  for (const seg of segments) {
    if (current === null || typeof current !== "object") return undefined
    if (FORBIDDEN_PATH_SEGMENTS.has(seg) || !PATH_SEGMENT_RE.test(seg)) return undefined
    if (Array.isArray(current)) {
      if (!CANONICAL_ARRAY_INDEX_RE.test(seg)) return undefined
      const idx = Number.parseInt(seg, 10)
      if (idx >= current.length) return undefined
      current = current[idx]
    } else {
      if (!Object.hasOwn(current, seg)) return undefined
      current = (current as Record<string, unknown>)[seg]
    }
  }
  return current
}

function evaluateRule(payload: unknown, rule: BotWebhookPayloadFilterRule): boolean {
  const actual = resolvePayloadPath(payload, rule.path)
  switch (rule.op) {
    case "eq":
      return isComparablePrimitive(actual) && normalizePrimitive(actual) === normalizePrimitive(rule.value)
    case "neq":
      return !(isComparablePrimitive(actual) && normalizePrimitive(actual) === normalizePrimitive(rule.value))
    case "in": {
      if (!isComparablePrimitive(actual)) return false
      const normActual = normalizePrimitive(actual)
      return rule.value.some((candidate) => normActual === normalizePrimitive(candidate))
    }
    case "not_in": {
      if (!isComparablePrimitive(actual)) return true
      const normActual = normalizePrimitive(actual)
      return !rule.value.some((candidate) => normActual === normalizePrimitive(candidate))
    }
    case "contains": {
      const needle = rule.value.toLowerCase()
      if (typeof actual === "string") {
        return actual.toLowerCase().includes(needle)
      }
      if (Array.isArray(actual)) {
        const scanLimit = Math.min(actual.length, BOT_WEBHOOK_PAYLOAD_FILTER_MAX_ARRAY_SCAN)
        for (let i = 0; i < scanLimit; i += 1) {
          const item = actual[i]
          if (isComparablePrimitive(item) && normalizePrimitive(item) === needle) {
            return true
          }
        }
      }
      return false
    }
    case "exists": {
      const present = actual !== undefined && actual !== null
      return rule.value ? present : !present
    }
  }
}

export function matchesWebhookPayloadFilter(
  payload: unknown,
  filter: BotWebhookPayloadFilter | null | undefined,
): boolean {
  if (!filter || filter.rules.length === 0) return true
  if (payload === null || typeof payload !== "object") return false
  if (filter.match === "any") {
    return filter.rules.some((rule) => evaluateRule(payload, rule))
  }
  return filter.rules.every((rule) => evaluateRule(payload, rule))
}

export function resolveWebhookCoalesceKey(
  payload: unknown,
  eventType: string,
  keyPath?: string | null,
): string {
  const trimmedPath = keyPath?.trim()
  if (trimmedPath) {
    const resolved = resolvePayloadPath(payload, trimmedPath)
    if (isComparablePrimitive(resolved)) {
      return `k:${trimmedPath}:${normalizePrimitive(resolved)}`
    }
  }
  return `e:${eventType.trim().toLowerCase()}`
}

function formatScalarForDisplay(value: BotWebhookPayloadScalar): string {
  return typeof value === "string" ? `"${value}"` : String(value)
}

export function formatPayloadFilterRule(rule: BotWebhookPayloadFilterRule): string {
  switch (rule.op) {
    case "eq":
      return `${rule.path} equals ${formatScalarForDisplay(rule.value)}`
    case "neq":
      return `${rule.path} does not equal ${formatScalarForDisplay(rule.value)}`
    case "contains":
      return `${rule.path} contains ${formatScalarForDisplay(rule.value)}`
    case "in":
      return `${rule.path} is one of [${rule.value.map(String).join(", ")}]`
    case "not_in":
      return `${rule.path} is not one of [${rule.value.map(String).join(", ")}]`
    case "exists":
      return rule.value ? `${rule.path} exists` : `${rule.path} is missing`
  }
}

export function formatCoalesceSummary(coalesce: BotWebhookCoalesce): string {
  const keyPath = coalesce.keyPath?.trim()
  return keyPath
    ? `${coalesce.windowSec}s cooldown · by ${keyPath}`
    : `${coalesce.windowSec}s cooldown · per event type`
}
