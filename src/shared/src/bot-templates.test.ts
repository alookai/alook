import { describe, expect, it } from "vitest"
import * as sharedRoot from "./index"
import { BOT_TEMPLATES, getBotTemplateById, type BotTemplateId } from "./bot-templates"
import { BOT_INITIAL_MEMORY_MAX_BYTES, BotInitialMemorySchema } from "./community/bot-initial-memory"
import { HostCommandSchema } from "./community/cli-contract"
import { BotCreationProposalSchema } from "./community/bot-creation"
import { CommunityBotCreateRequestSchema } from "./schemas"

const EXPECTED_IDS: readonly BotTemplateId[] = [
  "design-frontend",
  "architect-backend",
  "ops-monitoring",
  "personal-assistant",
  "content-writer",
]

describe("@alook/shared/bot-templates", () => {
  it("exposes all 5 frozen v1 templates with valid schema-compliant memoryMd", () => {
    expect(BOT_TEMPLATES.map((template) => template.id)).toEqual(EXPECTED_IDS)
    const encoder = new TextEncoder()
    for (const template of BOT_TEMPLATES) {
      expect(template.role.trim().length).toBeGreaterThan(0)
      expect(template.description.trim().length).toBeGreaterThan(0)
      expect(BotInitialMemorySchema.safeParse(template.memoryMd).success).toBe(true)
      expect(encoder.encode(template.memoryMd).byteLength).toBeLessThanOrEqual(
        BOT_INITIAL_MEMORY_MAX_BYTES,
      )
      expect(template.memoryMd.endsWith("\n")).toBe(true)
      expect(template.memoryMd).toContain("## Red Lines")
      expect(template.memoryMd).toContain("## First-Run Checklist (Delete Each Item Once Done)")
      expect(template.memoryMd).toContain("## Facts")
      expect(template.memoryMd).toContain("## Rules")
      expect(template.memoryMd).toContain("## Experiences")
      expect(getBotTemplateById(template.id)).toBe(template)
    }
    expect(getBotTemplateById("unknown-template")).toBeUndefined()
    const pa = getBotTemplateById("personal-assistant")
    expect(pa?.memoryMd).toContain("`\u7701\u5fc3`")
  })

  it("stays isolated as a leaf export and is never re-exported from the root barrel", () => {
    expect("BOT_TEMPLATES" in sharedRoot).toBe(false)
    expect("getBotTemplateById" in sharedRoot).toBe(false)
  })
})

describe("BotInitialMemorySchema and seedMemoryMd contracts", () => {
  const validBotCreate = {
    name: "Helper",
    machineId: "m1",
    runtime: "claude-code",
  }

  it("enforces non-blank, NUL-free, and <= 16,384 UTF-8 byte bounds", () => {
    expect(BotInitialMemorySchema.safeParse("## Red Lines\n").success).toBe(true)
    expect(BotInitialMemorySchema.safeParse("a".repeat(BOT_INITIAL_MEMORY_MAX_BYTES)).success).toBe(true)
    expect(BotInitialMemorySchema.safeParse("a".repeat(BOT_INITIAL_MEMORY_MAX_BYTES + 1)).success).toBe(false)
    // 4-byte UTF-8 emoji boundary: 4096 * 4 = 16384 bytes passes; +1 byte fails
    expect(BotInitialMemorySchema.safeParse("\u{1F600}".repeat(4096)).success).toBe(true)
    expect(BotInitialMemorySchema.safeParse(`${"\u{1F600}".repeat(4096)}a`).success).toBe(false)
    expect(BotInitialMemorySchema.safeParse("").success).toBe(false)
    expect(BotInitialMemorySchema.safeParse("   \n\t  ").success).toBe(false)
    expect(BotInitialMemorySchema.safeParse("hello\0world").success).toBe(false)
  })

  it("validates optional memoryMd on CommunityBotCreateRequestSchema while omitting it from proposals", () => {
    const sample = BOT_TEMPLATES[0]!.memoryMd
    expect(
      CommunityBotCreateRequestSchema.safeParse({ ...validBotCreate, memoryMd: sample }).success,
    ).toBe(true)
    expect(
      CommunityBotCreateRequestSchema.safeParse({ ...validBotCreate, memoryMd: "   " }).success,
    ).toBe(false)
    expect(
      BotCreationProposalSchema.safeParse({
        name: "Helper",
        machineId: "m1",
        backendId: "claude-code",
        reason: "need help",
        memoryMd: sample,
      }).success,
    ).toBe(false)
  })

  it("accepts valid seedMemoryMd and rejects invalid seedMemoryMd on bot:added and agent:event", () => {
    const sample = "## Red Lines\n\n1. Test rule\n"
    expect(
      HostCommandSchema.safeParse({
        type: "bot:added",
        botId: "b1",
        name: "Helper",
        seedMemoryMd: sample,
      }).success,
    ).toBe(true)
    expect(
      HostCommandSchema.safeParse({
        type: "bot:added",
        botId: "b1",
        seedMemoryMd: "bad\0nul",
      }).success,
    ).toBe(false)
    expect(
      HostCommandSchema.safeParse({
        type: "agent:event",
        agentId: "b1",
        config: { v: 1, runtime: "claude-code" },
        launchId: "l1",
        prompt: "hello",
        seedMemoryMd: sample,
      }).success,
    ).toBe(true)
    expect(
      HostCommandSchema.safeParse({
        type: "agent:event",
        agentId: "b1",
        config: { v: 1, runtime: "claude-code" },
        launchId: "l1",
        prompt: "hello",
        seedMemoryMd: "a".repeat(BOT_INITIAL_MEMORY_MAX_BYTES + 1),
      }).success,
    ).toBe(false)
  })
})
