import { describe, expect, it, vi } from "vitest"
import {
  BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC,
  BOT_WEBHOOK_COALESCE_MIN_WINDOW_SEC,
  BOT_WEBHOOK_PAYLOAD_FILTER_MAX_ARRAY_SCAN,
  BOT_WEBHOOK_PAYLOAD_FILTER_MAX_DEPTH,
  BOT_WEBHOOK_PAYLOAD_FILTER_MAX_LIST_ITEMS,
  BOT_WEBHOOK_PAYLOAD_FILTER_MAX_RULES,
  BOT_WEBHOOK_PAYLOAD_FILTER_PATH_MAX_LENGTH,
  BotWebhookCoalesceSchema,
  BotWebhookPayloadFilterSchema,
  BotWebhookPayloadPathSchema,
  formatCoalesceSummary,
  formatPayloadFilterRule,
  matchesWebhookPayloadFilter,
  parseBotWebhookRuntimeConfig,
  resolvePayloadPath,
  resolveWebhookCoalesceKey,
} from "../../src/community/bot-webhook-payload-filter"
import { checkRateLimit } from "../../src/community/rate-limit"

describe("BotWebhookPayloadPathSchema & resolvePayloadPath", () => {
  it("accepts valid dot-paths up to max depth and rejects invalid or prototype-polluting paths", () => {
    expect(BotWebhookPayloadPathSchema.safeParse("workflow_run.conclusion").success).toBe(true)
    expect(BotWebhookPayloadPathSchema.safeParse("a.b.c.d.e.f.g.h").success).toBe(true)
    expect(BotWebhookPayloadPathSchema.safeParse("items.0.data-id_1").success).toBe(true)

    // Depth > 8
    expect(
      BotWebhookPayloadPathSchema.safeParse(
        Array.from({ length: BOT_WEBHOOK_PAYLOAD_FILTER_MAX_DEPTH + 1 }, (_, i) => `k${i}`).join("."),
      ).success,
    ).toBe(false)

    // Path > 128 chars
    expect(
      BotWebhookPayloadPathSchema.safeParse("a".repeat(BOT_WEBHOOK_PAYLOAD_FILTER_PATH_MAX_LENGTH + 1)).success,
    ).toBe(false)

    // Prototype pollution & malformed segments
    for (const bad of [
      "",
      "   ",
      ".leading",
      "trailing.",
      "a..b",
      "a[0].b",
      "a.*.b",
      "a b",
      "__proto__",
      "data.__proto__.polluted",
      "constructor.prototype",
      "a.prototype.b",
    ]) {
      expect(BotWebhookPayloadPathSchema.safeParse(bad).success, `expected "${bad}" to fail`).toBe(false)
    }
  })

  it("traverses plain objects and canonical array indices strictly via Object.hasOwn without prototype leaks", () => {
    const payload = {
      workflow_run: { name: "CI Gate", conclusion: "failure", attempt: 2 },
      commits: [{ id: "abc", author: { name: "Ada" } }],
      livemode: false,
    }
    expect(resolvePayloadPath(payload, "workflow_run.name")).toBe("CI Gate")
    expect(resolvePayloadPath(payload, "commits.0.author.name")).toBe("Ada")
    expect(resolvePayloadPath(payload, "livemode")).toBe(false)

    // Non-canonical array indices and out-of-bounds return undefined
    expect(resolvePayloadPath(payload, "commits.00.id")).toBeUndefined()
    expect(resolvePayloadPath(payload, "commits.1.id")).toBeUndefined()
    expect(resolvePayloadPath(payload, "commits.length")).toBeUndefined()

    // Inherited prototype properties are never exposed
    expect(resolvePayloadPath(payload, "toString")).toBeUndefined()
    expect(resolvePayloadPath(payload, "constructor")).toBeUndefined()
    expect(resolvePayloadPath(payload, "__proto__")).toBeUndefined()
    expect(resolvePayloadPath(payload, "workflow_run.hasOwnProperty")).toBeUndefined()

    // Non-object / null payloads safely resolve to undefined
    expect(resolvePayloadPath(null, "a")).toBeUndefined()
    expect(resolvePayloadPath(undefined, "a")).toBeUndefined()
    expect(resolvePayloadPath("plain text", "a")).toBeUndefined()
    expect(resolvePayloadPath(42, "a")).toBeUndefined()
  })
})

describe("BotWebhookPayloadFilterSchema & matchesWebhookPayloadFilter", () => {
  it("enforces rule count, list item count, and coalesce windowSec bounds", () => {
    const validRule = { path: "action", op: "eq" as const, value: "opened" }
    expect(BotWebhookPayloadFilterSchema.safeParse({ rules: [] }).success).toBe(false)
    expect(
      BotWebhookPayloadFilterSchema.safeParse({
        rules: Array.from({ length: BOT_WEBHOOK_PAYLOAD_FILTER_MAX_RULES }, () => validRule),
      }).success,
    ).toBe(true)
    expect(
      BotWebhookPayloadFilterSchema.safeParse({
        rules: Array.from({ length: BOT_WEBHOOK_PAYLOAD_FILTER_MAX_RULES + 1 }, () => validRule),
      }).success,
    ).toBe(false)

    expect(
      BotWebhookPayloadFilterSchema.safeParse({
        rules: [
          {
            path: "action",
            op: "in",
            value: Array.from({ length: BOT_WEBHOOK_PAYLOAD_FILTER_MAX_LIST_ITEMS + 1 }, (_, i) => `v${i}`),
          },
        ],
      }).success,
    ).toBe(false)

    expect(BotWebhookCoalesceSchema.safeParse({ windowSec: BOT_WEBHOOK_COALESCE_MIN_WINDOW_SEC - 1 }).success).toBe(false)
    expect(BotWebhookCoalesceSchema.safeParse({ windowSec: BOT_WEBHOOK_COALESCE_MIN_WINDOW_SEC }).success).toBe(true)
    expect(BotWebhookCoalesceSchema.safeParse({ windowSec: BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC }).success).toBe(true)
    expect(BotWebhookCoalesceSchema.safeParse({ windowSec: BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC + 1 }).success).toBe(false)
    expect(BotWebhookCoalesceSchema.safeParse({ windowSec: 30.5 }).success).toBe(false)
  })

  it("evaluates all 6 operators with case-insensitive canonical scalar normalization and deterministic missing-path behavior", () => {
    const payload = {
      action: "Completed",
      livemode: false,
      status_code: 500,
      workflow_run: {
        name: "CI Gate",
        conclusion: "failure",
        summary: "Unit tests FAILED on linux",
      },
      tags: ["Prod", "billing", 404, true],
      empty_field: null,
      nested: { obj: true },
    }

    // Null / undefined filter allows everything
    expect(matchesWebhookPayloadFilter(payload, null)).toBe(true)
    expect(matchesWebhookPayloadFilter(undefined, null)).toBe(true)

    // eq & neq (including boolean/number string normalization and missing paths)
    expect(
      matchesWebhookPayloadFilter(payload, {
        match: "all",
        rules: [
          { path: "action", op: "eq", value: "completed" },
          { path: "livemode", op: "eq", value: "false" },
          { path: "livemode", op: "eq", value: false },
          { path: "status_code", op: "eq", value: "500" },
          { path: "status_code", op: "eq", value: 500 },
          { path: "workflow_run.name", op: "neq", value: "Cache Cleanup" },
          { path: "missing.path", op: "neq", value: "anything" },
          { path: "empty_field", op: "neq", value: "anything" },
        ],
      }),
    ).toBe(true)

    // eq fails closed on missing, null, or non-scalar objects/arrays
    expect(
      matchesWebhookPayloadFilter(payload, {
        match: "all",
        rules: [{ path: "missing.path", op: "eq", value: "" }],
      }),
    ).toBe(false)
    expect(
      matchesWebhookPayloadFilter(payload, {
        match: "all",
        rules: [{ path: "empty_field", op: "eq", value: "null" }],
      }),
    ).toBe(false)
    expect(
      matchesWebhookPayloadFilter(payload, {
        match: "all",
        rules: [{ path: "nested", op: "eq", value: "[object Object]" }],
      }),
    ).toBe(false)

    // in & not_in
    expect(
      matchesWebhookPayloadFilter(payload, {
        match: "all",
        rules: [
          { path: "workflow_run.conclusion", op: "in", value: ["FAILURE", "timed_out"] },
          { path: "workflow_run.name", op: "not_in", value: ["Cache Cleanup", "Auto-Tag"] },
          { path: "missing.path", op: "not_in", value: ["Cache Cleanup"] },
        ],
      }),
    ).toBe(true)
    expect(
      matchesWebhookPayloadFilter(payload, {
        match: "all",
        rules: [{ path: "missing.path", op: "in", value: ["failure"] }],
      }),
    ).toBe(false)

    // contains on string and primitive array (with 64-element scan cap)
    expect(
      matchesWebhookPayloadFilter(payload, {
        match: "all",
        rules: [
          { path: "workflow_run.summary", op: "contains", value: "failed" },
          { path: "tags", op: "contains", value: "prod" },
          { path: "tags", op: "contains", value: "404" },
          { path: "tags", op: "contains", value: "true" },
        ],
      }),
    ).toBe(true)

    const longArrayPayload = {
      labels: [
        ...Array.from({ length: BOT_WEBHOOK_PAYLOAD_FILTER_MAX_ARRAY_SCAN }, (_, i) => `t${i}`),
        "beyond_cap",
      ],
    }
    expect(
      matchesWebhookPayloadFilter(longArrayPayload, {
        match: "all",
        rules: [{ path: "labels", op: "contains", value: `t${BOT_WEBHOOK_PAYLOAD_FILTER_MAX_ARRAY_SCAN - 1}` }],
      }),
    ).toBe(true)
    expect(
      matchesWebhookPayloadFilter(longArrayPayload, {
        match: "all",
        rules: [{ path: "labels", op: "contains", value: "beyond_cap" }],
      }),
    ).toBe(false)

    // exists true / false
    expect(
      matchesWebhookPayloadFilter(payload, {
        match: "all",
        rules: [
          { path: "nested", op: "exists", value: true },
          { path: "empty_field", op: "exists", value: false },
          { path: "missing.field", op: "exists", value: false },
        ],
      }),
    ).toBe(true)
    expect(
      matchesWebhookPayloadFilter(payload, {
        match: "all",
        rules: [{ path: "empty_field", op: "exists", value: true }],
      }),
    ).toBe(false)

    // match: "any" (OR)
    expect(
      matchesWebhookPayloadFilter(payload, {
        match: "any",
        rules: [
          { path: "workflow_run.conclusion", op: "eq", value: "success" },
          { path: "status_code", op: "eq", value: 500 },
        ],
      }),
    ).toBe(true)
    expect(
      matchesWebhookPayloadFilter(payload, {
        match: "any",
        rules: [
          { path: "workflow_run.conclusion", op: "eq", value: "success" },
          { path: "status_code", op: "eq", value: 200 },
        ],
      }),
    ).toBe(false)

    // Non-JSON / non-object payloads fail closed across ALL operators (including neq, not_in, exists:false)
    for (const nonObj of [undefined, null, "plain text", 42, true]) {
      expect(
        matchesWebhookPayloadFilter(nonObj, {
          match: "all",
          rules: [{ path: "level", op: "eq", value: "error" }],
        }),
      ).toBe(false)
      expect(
        matchesWebhookPayloadFilter(nonObj, {
          match: "all",
          rules: [{ path: "workflow_run.name", op: "neq", value: "Cache Cleanup" }],
        }),
      ).toBe(false)
      expect(
        matchesWebhookPayloadFilter(nonObj, {
          match: "all",
          rules: [{ path: "workflow_run.name", op: "not_in", value: ["Cache Cleanup"] }],
        }),
      ).toBe(false)
      expect(
        matchesWebhookPayloadFilter(nonObj, {
          match: "all",
          rules: [{ path: "missing.field", op: "exists", value: false }],
        }),
      ).toBe(false)
    }

    // Valid empty JSON object `{}` still evaluates missing fields as true for neq / not_in / exists:false
    expect(
      matchesWebhookPayloadFilter(
        {},
        {
          match: "all",
          rules: [
            { path: "workflow_run.name", op: "neq", value: "Cache Cleanup" },
            { path: "workflow_run.name", op: "not_in", value: ["Cache Cleanup"] },
            { path: "missing.field", op: "exists", value: false },
          ],
        },
      ),
    ).toBe(true)
  })
})

describe("resolveWebhookCoalesceKey, runtime config parsing, and formatters", () => {
  it("resolves coalesce keys from primitive payload paths and falls back to eventType", () => {
    const payload = {
      workflow_run: { name: "CI Gate" },
      issue: { id: 901, metadata: { nested: true } },
    }
    expect(resolveWebhookCoalesceKey(payload, "workflow_run.completed", "workflow_run.name")).toBe(
      "k:workflow_run.name:ci gate",
    )
    expect(resolveWebhookCoalesceKey(payload, "issue.created", "issue.id")).toBe("k:issue.id:901")
    // Missing or non-primitive path falls back cleanly to eventType
    expect(resolveWebhookCoalesceKey(payload, "issue.created", "issue.missing")).toBe("e:issue.created")
    expect(resolveWebhookCoalesceKey(payload, "issue.created", "issue.metadata")).toBe("e:issue.created")
    expect(resolveWebhookCoalesceKey(payload, "Workflow_Run.Completed", null)).toBe("e:workflow_run.completed")
    expect(resolveWebhookCoalesceKey(undefined, "generic", "a.b")).toBe("e:generic")
  })

  it("parses webhook runtime config safely from config_json and formats summaries cleanly", () => {
    expect(parseBotWebhookRuntimeConfig(null)).toEqual({ payloadFilter: null, coalesce: null })
    expect(parseBotWebhookRuntimeConfig("{bad-json")).toEqual({ payloadFilter: null, coalesce: null })

    const parsed = parseBotWebhookRuntimeConfig(
      JSON.stringify({
        payloadFilter: {
          match: "all",
          rules: [{ path: "workflow_run.name", op: "neq", value: "Cache Cleanup" }],
        },
        coalesce: { windowSec: 60, keyPath: "workflow_run.name" },
      }),
    )
    expect(parsed.payloadFilter?.rules).toHaveLength(1)
    expect(parsed.coalesce).toEqual({ windowSec: 60, keyPath: "workflow_run.name" })

    expect(
      formatPayloadFilterRule({ path: "workflow_run.name", op: "eq", value: "CI" }),
    ).toBe('workflow_run.name equals "CI"')
    expect(
      formatPayloadFilterRule({ path: "workflow_run.name", op: "neq", value: "Cache Cleanup" }),
    ).toBe('workflow_run.name does not equal "Cache Cleanup"')
    expect(
      formatPayloadFilterRule({ path: "workflow_run.name", op: "contains", value: "Deploy" }),
    ).toBe('workflow_run.name contains "Deploy"')
    expect(
      formatPayloadFilterRule({ path: "action", op: "in", value: ["opened", "reopened"] }),
    ).toBe("action is one of [opened, reopened]")
    expect(
      formatPayloadFilterRule({ path: "action", op: "not_in", value: ["closed"] }),
    ).toBe("action is not one of [closed]")
    expect(
      formatPayloadFilterRule({ path: "issue.assignee", op: "exists", value: true }),
    ).toBe("issue.assignee exists")
    expect(
      formatPayloadFilterRule({ path: "issue.assignee", op: "exists", value: false }),
    ).toBe("issue.assignee is missing")
    expect(formatCoalesceSummary({ windowSec: 60, keyPath: "workflow_run.name" })).toBe(
      "60s cooldown · by workflow_run.name",
    )
    expect(formatCoalesceSummary({ windowSec: 120, keyPath: null })).toBe(
      "120s cooldown · per event type",
    )
  })
})

describe("checkRateLimit webhook:coalesce policy", () => {
  it("ignores RATE_LIMIT_MAX_MULTIPLIER, forwards dynamic windowMs, and fails open on DO errors", async () => {
    const fetcher = vi.fn(async () => Response.json({ allowed: true }))
    const env = { RATE_LIMIT_MAX_MULTIPLIER: "1000" } as Parameters<typeof checkRateLimit>[0]

    const okRes = await checkRateLimit(
      env,
      "webhook:coalesce",
      "wh_1:abc123",
      { windowMs: 45_000 },
      fetcher,
    )
    expect(okRes).toEqual({ allowed: true })
    const [, path, init] = fetcher.mock.calls[0] as unknown as [unknown, string, RequestInit]
    expect(path).toBe("/rate-limit/check")
    expect(JSON.parse(init.body as string)).toEqual({
      name: "webhook:coalesce",
      key: "wh_1:abc123",
      windowMs: 45_000,
      max: 1,
    })

    // Fails open on 503 or transport error
    fetcher.mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
    await expect(
      checkRateLimit(env, "webhook:coalesce", "wh_1:abc123", { windowMs: 45_000 }, fetcher),
    ).resolves.toEqual({ allowed: true })

    fetcher.mockRejectedValueOnce(new Error("DO timeout"))
    await expect(
      checkRateLimit(env, "webhook:coalesce", "wh_1:abc123", { windowMs: 45_000 }, fetcher),
    ).resolves.toEqual({ allowed: true })
  })
})
