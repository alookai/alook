import { describe, expect, it } from "vitest"
import {
  formatBotWebhookCoalesceZodError,
  formatBotWebhookFormZodError,
  formatBotWebhookPathZodError,
  formatBotWebhookRulesZodError,
  formatBotWebhookSecretZodError,
} from "./bot-trigger-zod-error"

describe("bot-trigger-zod-error structural localization", () => {
  it("maps field path validation failures structurally without reading issue.message", () => {
    expect(formatBotWebhookPathZodError("", [{ code: "too_small", path: [] }])).toBe("Field path is required")
    expect(
      formatBotWebhookPathZodError("a".repeat(129), [{ code: "too_big", path: [] }]),
    ).toBe("Field path must be at most 128 characters")
    expect(
      formatBotWebhookPathZodError("a.b.c.d.e.f.g.h.i", [{ code: "custom", path: [] }]),
    ).toBe("Field path can have at most 8 segments")
    expect(
      formatBotWebhookPathZodError("a.bad$char", [{ code: "custom", path: [] }]),
    ).toBe("Field path can only use letters, digits, _, and -")
    expect(
      formatBotWebhookPathZodError("payload.__proto__", [{ code: "custom", path: [] }]),
    ).toBe("This field path segment is forbidden")
    expect(
      formatBotWebhookPathZodError("valid.path", [{ code: "custom", path: [] }]),
    ).toBe("Invalid field path")
  })

  it("maps secret, rules, coalesce, and form issues structurally", () => {
    expect(formatBotWebhookSecretZodError([{ code: "too_big", path: ["signingSecret"] }], "short")).toBe(
      "Security key must be at most 256 characters.",
    )
    expect(formatBotWebhookSecretZodError([{ code: "too_small", path: ["signingSecret"] }], "short")).toBe("short")

    expect(formatBotWebhookRulesZodError([])).toBe("Check the match rules and try again.")
    expect(formatBotWebhookRulesZodError([{ code: "too_small", path: ["rules"] }])).toBe(
      "At least one filter rule is required.",
    )
    expect(formatBotWebhookRulesZodError([{ code: "too_big", path: ["rules"] }])).toBe(
      "You can add at most 16 filter rules.",
    )
    expect(formatBotWebhookRulesZodError([{ code: "too_big", path: ["rules", 0, "value"] }])).toBe(
      "You can add at most 32 match values.",
    )
    expect(formatBotWebhookRulesZodError([{ code: "invalid_type", path: ["match"] }])).toBe(
      "Check the match rules and try again.",
    )

    expect(formatBotWebhookCoalesceZodError([])).toBe("Check the duplicate alert settings.")
    expect(formatBotWebhookCoalesceZodError([{ code: "too_big", path: ["windowSec"] }])).toBe(
      "Cooldown must be 10–3600 seconds",
    )
    expect(formatBotWebhookCoalesceZodError([{ code: "custom", path: ["keyPath"] }])).toBe("Invalid field path")
    expect(formatBotWebhookCoalesceZodError([{ code: "custom", path: ["other"] }])).toBe(
      "Check the duplicate alert settings.",
    )

    expect(formatBotWebhookFormZodError([])).toBe("Check the fields and try again.")
    expect(formatBotWebhookFormZodError([{ code: "too_small", path: ["name"] }])).toBe("Name is required")
    expect(formatBotWebhookFormZodError([{ code: "too_big", path: ["name"] }])).toBe(
      "Name must be 80 characters or fewer.",
    )
    expect(formatBotWebhookFormZodError([{ code: "too_small", path: ["signingSecret"] }])).toBe(
      "Security key must be at least 8 characters.",
    )
    expect(formatBotWebhookFormZodError([{ code: "custom", path: ["eventFilter", 0] }])).toBe(
      "Event name must be dot-separated segments of letters, digits, _, and -",
    )
    expect(formatBotWebhookFormZodError([{ code: "too_big", path: ["payloadFilter", "rules"] }])).toBe(
      "You can add at most 16 filter rules.",
    )
    expect(formatBotWebhookFormZodError([{ code: "too_small", path: ["coalesce", "windowSec"] }])).toBe(
      "Cooldown must be 10–3600 seconds",
    )
    expect(formatBotWebhookFormZodError([{ code: "custom", path: [] }])).toBe(
      "Provide at least one field to update.",
    )
    expect(formatBotWebhookFormZodError([{ code: "invalid_type", path: ["provider"] }])).toBe(
      "Check the fields and try again.",
    )
  })
})
