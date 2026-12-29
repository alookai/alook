import { describe, it, expect } from "vitest"
import {
  HostReadyMessageSchema,
  CommunityDaemonActivateRequestSchema,
  CommunityBotCreateRequestSchema,
  CommunityBotPatchRequestSchema,
  CommunityServerOnboardRequestSchema,
  AgentActivityMessageSchema,
  BotAuditEventSchema,
  HostBotAuditEventFrameSchema,
  CommunityAgentNapRequestSchema,
  CommunityMachineRuntimeSchema,
  RuntimeReasoningCatalogSchema,
  COMMUNITY_REASONING_MODELS_MAX,
} from "./schemas"
import { decodeCommunityBrowserEvent, encodeCommunityBrowserEvent, WS_EVENTS } from "./community/ws-events"
import { projectSplitBotProfileEvents } from "./community/actor-egress"

describe("large runtime model catalogs", () => {
  const catalog = (count: number) => ({
    updateMode: "unsupported" as const,
    models: Array.from({ length: count }, (_, index) => ({
      id: `provider/model-${index}`,
      supportedReasoningEfforts: [],
    })),
  })

  it("retains all 598 models through the machine runtime wire schema", () => {
    const reasoning = catalog(598)
    const runtime = CommunityMachineRuntimeSchema.parse({ id: "opencode", reasoning })
    expect(runtime.reasoning).toEqual(reasoning)
  })

  it("accepts the full bound and truncates overflow through the machine wire schema", () => {
    expect(RuntimeReasoningCatalogSchema.parse(catalog(COMMUNITY_REASONING_MODELS_MAX)))
      .toEqual(catalog(COMMUNITY_REASONING_MODELS_MAX))
    const overflow = catalog(COMMUNITY_REASONING_MODELS_MAX + 1)
    const reasoning = { ...overflow, defaultModelId: overflow.models.at(-1)!.id,
      models: [null, overflow.models[0], ...overflow.models] }
    expect(CommunityMachineRuntimeSchema.parse({ id: "opencode", reasoning }).reasoning)
      .toEqual({ ...catalog(COMMUNITY_REASONING_MODELS_MAX), defaultModelId: reasoning.defaultModelId })
  })
})

const usageSnapshot = (index: number) => ({
  botId: "bot_1",
  day: `2026-08-${String(index + 1).padStart(2, "0")}`,
  metrics: { input: index, output: 0, cache: null },
})

function validCreatePayload(image?: string) {
  return {
    name: "MyBot",
    machineId: "m1",
    runtime: "node",
    ...(image !== undefined ? { image } : {}),
  }
}

describe("CommunityServerOnboardRequestSchema", () => {
  it("accepts unique bots with one prompt each and an included lead", () => {
    expect(CommunityServerOnboardRequestSchema.safeParse({
      bots: [
        { id: "bot-a", wakePrompt: "Lead the welcome." },
        { id: "bot-b", wakePrompt: "Wait for a task." },
      ],
      leadBotId: "bot-a",
      action: { type: "wake", botId: "bot-a" },
    }).success).toBe(true)
  })

  it("rejects duplicates, missing leads, blank prompts, and extra fields", () => {
    expect(CommunityServerOnboardRequestSchema.safeParse({
      bots: [
        { id: "bot-a", wakePrompt: "Lead" },
        { id: "bot-a", wakePrompt: "Do" },
      ],
      leadBotId: "bot-a",
      action: { type: "finalize" },
    }).success).toBe(false)
    expect(CommunityServerOnboardRequestSchema.safeParse({
      bots: [],
      leadBotId: "bot-a",
      action: { type: "finalize" },
    }).success).toBe(false)
    expect(CommunityServerOnboardRequestSchema.safeParse({
      bots: [{ id: "bot-a", wakePrompt: "   " }],
      leadBotId: "bot-a",
      action: { type: "finalize" },
    }).success).toBe(false)
    expect(CommunityServerOnboardRequestSchema.safeParse({
      bots: [{ id: "bot-a", wakePrompt: "Welcome" }],
      leadBotId: "bot-b",
      action: { type: "finalize" },
    }).success).toBe(false)
    expect(CommunityServerOnboardRequestSchema.safeParse({
      bots: [{ id: "bot-a", wakePrompt: "Welcome" }],
      leadBotId: "bot-a",
      action: { type: "finalize" },
      channelId: "not-supported",
    }).success).toBe(false)
    expect(CommunityServerOnboardRequestSchema.safeParse({
      bots: [{ id: "bot-a", wakePrompt: "Welcome" }],
      leadBotId: "bot-a",
      action: { type: "wake", botId: "bot-b" },
    }).success).toBe(false)
  })
})

describe("CommunityAgentNapRequestSchema", () => {
  it("accepts absent handoff but rejects explicit null", () => {
    expect(CommunityAgentNapRequestSchema.parse({})).toEqual({})
    expect(CommunityAgentNapRequestSchema.safeParse({ handoff: null }).success).toBe(false)
  })
  it("rejects whitespace-only handoffs without trimming valid literal content", () => {
    expect(CommunityAgentNapRequestSchema.safeParse({ handoff: "  \n\t" }).success).toBe(false)
    const handoff = "  literal \\\\n text\n€€ 🎉  \n"
    expect(CommunityAgentNapRequestSchema.parse({ handoff }).handoff).toBe(handoff)
  })
})

describe("AgentActivityMessageSchema", () => {
  it("accepts 30 daily snapshots and rejects 31", () => {
    const frame = {
      type: "agent_activity",
      agentId: "bot_1",
      state: "idle",
      dailyUsage: Array.from({ length: 30 }, (_, index) => usageSnapshot(index)),
    }
    expect(AgentActivityMessageSchema.safeParse(frame).success).toBe(true)
    expect(AgentActivityMessageSchema.safeParse({
      ...frame,
      dailyUsage: [...frame.dailyUsage, usageSnapshot(30)],
    }).success).toBe(false)
  })

  it("accepts up to 32 clone snapshots and rejects 33", () => {
    const clone = (index: number) => ({
      handle: `Evan#6524#${1000 + index}`,
      purpose: `Task ${index}`,
      status: index % 2 === 0 ? "working" as const : "idle" as const,
      createdAt: "2026-12-13T10:00:00.000Z",
      workingSince: index % 2 === 0 ? "2026-12-13T10:01:00.000Z" : null,
      backend: index % 2 === 0 ? "claude" : null,
      model: "gpt-5.4",
    })
    const frame = {
      type: "agent_activity",
      agentId: "bot_1",
      state: "running",
      clones: Array.from({ length: 32 }, (_, index) => clone(index)),
    }
    expect(AgentActivityMessageSchema.safeParse(frame).success).toBe(true)
    expect(AgentActivityMessageSchema.safeParse({
      ...frame,
      clones: [{ ...clone(0), backend: "" }],
    }).success).toBe(false)
    expect(AgentActivityMessageSchema.safeParse({
      ...frame,
      clones: [...frame.clones, clone(32)],
    }).success).toBe(false)
  })
})

describe("BOT_RUNTIME_SNAPSHOT and BOT_RUNTIME_UPDATE wire events", () => {
  it("encodes and decodes sanitized bot runtimes and rejects raw handle fields", () => {
    const clone = { id: "c_0123456789abcdef", purpose: "Audit avatar pulse", status: "working" as const, createdAt: "2026-12-13T10:00:00.000Z", workingSince: "2026-12-13T10:01:00.000Z", backend: "claude", model: "gpt-5.4" }
    const encodedSnapshot = encodeCommunityBrowserEvent({
      type: WS_EVENTS.BOT_RUNTIME_SNAPSHOT,
      bots: [{ botId: "bot_1", machineId: "machine_1", online: true, state: "working", clones: [clone] }],
      runningWorkThreads: [{ channelId: "wt_1", title: "Active thread", projectId: "proj_1", projectName: "alook", updatedAt: "2026-12-13T10:02:00.000Z", lastMessageAt: "2026-12-13T10:02:00.000Z" }],
    })
    expect(encodedSnapshot.ok).toBe(true)
    if (!encodedSnapshot.ok) return
    expect(decodeCommunityBrowserEvent(encodedSnapshot.envelope)).toEqual({ ok: true, event: encodedSnapshot.event })

    const encodedUpdate = encodeCommunityBrowserEvent({
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [{ botId: "bot_1", machineId: "machine_1", online: true, state: "idle", clones: [] }],
      removedBotIds: ["bot_2"],
    })
    expect(encodedUpdate.ok).toBe(true)
    if (!encodedUpdate.ok) return
    expect(decodeCommunityBrowserEvent(encodedUpdate.envelope)).toEqual({ ok: true, event: encodedUpdate.event })

    const leaky = encodeCommunityBrowserEvent({
      type: WS_EVENTS.BOT_RUNTIME_UPDATE,
      bots: [{ botId: "bot_1", machineId: "machine_1", online: true, state: "working", clones: [{ id: "c_0123456789abcdef", handle: "Evan#6524#2147", purpose: "Should reject raw handle", status: "working", createdAt: "2026-12-13T10:00:00.000Z" }] }],
    })
    expect(leaky.ok).toBe(false)
  })

  it("encodes and decodes standalone BOT_CONTEXT_USAGE updates and rejects invalid payloads", () => {
    const encoded = encodeCommunityBrowserEvent({
      type: WS_EVENTS.BOT_CONTEXT_USAGE,
      bots: [
        { botId: "bot_1", contextUsage: { used: 42_000, limit: 200_000 } },
        { botId: "bot_2", contextUsage: { used: 64_200 } },
        { botId: "bot_3", contextUsage: null },
      ],
      snapshot: true,
    })
    expect(encoded.ok).toBe(true)
    if (!encoded.ok) return
    expect(decodeCommunityBrowserEvent(encoded.envelope)).toEqual({ ok: true, event: encoded.event })

    expect(encodeCommunityBrowserEvent({
      type: WS_EVENTS.BOT_CONTEXT_USAGE,
      bots: [{ botId: "bot_1", contextUsage: { used: -1 } }],
    }).ok).toBe(false)
    expect(encodeCommunityBrowserEvent({
      type: WS_EVENTS.BOT_CONTEXT_USAGE,
      bots: [{ botId: "bot_1", contextUsage: { used: 100, limit: 0 } }],
    }).ok).toBe(false)
    expect(encodeCommunityBrowserEvent({
      type: WS_EVENTS.BOT_CONTEXT_USAGE,
      bots: [{ botId: "", contextUsage: null }],
    }).ok).toBe(false)
  })

  it("supports optional serverId on PROFILE_UPDATE and attaches it only to visibleProfile", () => {
    const split = projectSplitBotProfileEvents({
      id: "bot_1",
      name: "Helper",
      discriminator: "0001",
      aboutMe: "Bot bio",
      bannerColor: "#112233",
      ownerUserId: "u_owner",
      serverId: "srv_reveal",
    })
    expect(split.visibleProfile).toMatchObject({
      type: WS_EVENTS.PROFILE_UPDATE,
      userId: "bot_1",
      serverId: "srv_reveal",
      kind: "bot",
      ownerUserId: "u_owner",
    })
    expect("serverId" in split.hiddenProfile).toBe(false)
    expect(split.hiddenProfile.kind).toBe("human")

    const encodedVisible = encodeCommunityBrowserEvent(split.visibleProfile)
    expect(encodedVisible.ok).toBe(true)
    if (encodedVisible.ok) {
      expect(decodeCommunityBrowserEvent(encodedVisible.envelope)).toEqual({
        ok: true,
        event: encodedVisible.event,
      })
    }

    const encodedHidden = encodeCommunityBrowserEvent(split.hiddenProfile)
    expect(encodedHidden.ok).toBe(true)
    if (encodedHidden.ok) {
      expect(decodeCommunityBrowserEvent(encodedHidden.envelope)).toEqual({
        ok: true,
        event: encodedHidden.event,
      })
    }
  })
})

describe("BotImageUrlSchema (via CommunityBotCreateRequestSchema)", () => {
  it("accepts an https URL", () => {
    const res = CommunityBotCreateRequestSchema.safeParse(validCreatePayload("https://cdn.example.com/a.png"))
    expect(res.success).toBe(true)
  })

  it("accepts an avatar: procedural config", () => {
    const res = CommunityBotCreateRequestSchema.safeParse(validCreatePayload("avatar:shape=star"))
    expect(res.success).toBe(true)
  })

  it("rejects the internal bot-avatar upload route (owned exclusively by upload endpoints)", () => {
    const res = CommunityBotCreateRequestSchema.safeParse(validCreatePayload("/api/community/bots/b1/avatar"))
    expect(res.success).toBe(false)
  })

  it("rejects a bare (non-routable, non-https, non-avatar:) string", () => {
    const res = CommunityBotCreateRequestSchema.safeParse(validCreatePayload("not-a-url"))
    expect(res.success).toBe(false)
  })

  it("rejects http:// (only https:// is allowed)", () => {
    const res = CommunityBotCreateRequestSchema.safeParse(validCreatePayload("http://cdn.example.com/a.png"))
    expect(res.success).toBe(false)
  })

  it("rejects a protocol-relative URL (starts with `/` but resolves off-origin)", () => {
    const res = CommunityBotCreateRequestSchema.safeParse(validCreatePayload("//evil.com/pixel.gif"))
    expect(res.success).toBe(false)
  })

  it("rejects an arbitrary same-origin path that isn't the bot avatar route", () => {
    const res = CommunityBotCreateRequestSchema.safeParse(validCreatePayload("/some/internal/route"))
    expect(res.success).toBe(false)
  })

  it("rejects a bot avatar route for a different bot id shape (path traversal attempt)", () => {
    const res = CommunityBotCreateRequestSchema.safeParse(
      validCreatePayload("/api/community/bots/../../etc/passwd/avatar"),
    )
    expect(res.success).toBe(false)
  })

  it("image field remains optional", () => {
    const res = CommunityBotCreateRequestSchema.safeParse(validCreatePayload())
    expect(res.success).toBe(true)
  })
})

describe("BotImageUrlSchema (via CommunityBotPatchRequestSchema)", () => {
  it("rejects the internal bot-avatar upload route to prevent avatar triplet spoofing", () => {
    const res = CommunityBotPatchRequestSchema.safeParse({ image: "/api/community/bots/b1/avatar" })
    expect(res.success).toBe(false)
  })

  it("still accepts null to clear the image", () => {
    const res = CommunityBotPatchRequestSchema.safeParse({ image: null })
    expect(res.success).toBe(true)
  })

  it("accepts avatar: presets and https:// URLs", () => {
    expect(CommunityBotPatchRequestSchema.safeParse({ image: "avatar:sunset" }).success).toBe(true)
    expect(CommunityBotPatchRequestSchema.safeParse({ image: "https://cdn.example.com/a.png" }).success).toBe(true)
  })

  it("rejects an invalid image string", () => {
    const res = CommunityBotPatchRequestSchema.safeParse({ image: "ftp://nope" })
    expect(res.success).toBe(false)
  })
})

describe("CommunityBotCreateRequestSchema — model", () => {
  it("accepts a model string, accepts null, rejects empty and >100 chars", () => {
    expect(CommunityBotCreateRequestSchema.safeParse({ ...validCreatePayload(), model: "claude-opus-4-6" }).success).toBe(true)
    expect(CommunityBotCreateRequestSchema.safeParse({ ...validCreatePayload(), model: null }).success).toBe(true)
    // omitted is fine (untouched)
    expect(CommunityBotCreateRequestSchema.safeParse(validCreatePayload()).success).toBe(true)
    expect(CommunityBotCreateRequestSchema.safeParse({ ...validCreatePayload(), model: "" }).success).toBe(false)
    expect(CommunityBotCreateRequestSchema.safeParse({ ...validCreatePayload(), model: "x".repeat(101) }).success).toBe(false)
  })

  it("accepts optional boolean greet flag and rejects non-booleans", () => {
    expect(CommunityBotCreateRequestSchema.safeParse(validCreatePayload()).success).toBe(true)
    expect(CommunityBotCreateRequestSchema.safeParse({ ...validCreatePayload(), greet: true }).success).toBe(true)
    expect(CommunityBotCreateRequestSchema.safeParse({ ...validCreatePayload(), greet: false }).success).toBe(true)
    expect(CommunityBotCreateRequestSchema.safeParse({ ...validCreatePayload(), greet: "false" }).success).toBe(false)
  })
})

describe("CommunityBotPatchRequestSchema — model", () => {
  it("accepts {model: 'x'} and {model: null} as the sole field", () => {
    expect(CommunityBotPatchRequestSchema.safeParse({ model: "claude-opus-4-6" }).success).toBe(true)
    // explicit null must count as present for the at-least-one refine
    expect(CommunityBotPatchRequestSchema.safeParse({ model: null }).success).toBe(true)
  })
  it("rejects an empty object (no fields)", () => {
    expect(CommunityBotPatchRequestSchema.safeParse({}).success).toBe(false)
  })
})

describe("BotAuditEventSchema — model_changed", () => {
  it("parses a model_changed event with null-able from/to", () => {
    expect(
      BotAuditEventSchema.safeParse({ kind: "model_changed", payload: { from: "a", to: "b" } }).success,
    ).toBe(true)
    expect(
      BotAuditEventSchema.safeParse({ kind: "model_changed", payload: { from: null, to: "b" } }).success,
    ).toBe(true)
    expect(
      BotAuditEventSchema.safeParse({ kind: "model_changed", payload: { from: "a", to: null } }).success,
    ).toBe(true)
  })
  it("rejects a payload missing `to`", () => {
    expect(
      BotAuditEventSchema.safeParse({ kind: "model_changed", payload: { from: "a" } }).success,
    ).toBe(false)
  })
})

describe("BotAuditEventSchema — error", () => {
  it("parses an error event across all scopes with a null-able model", () => {
    for (const scope of ["spawn", "runtime", "exit", "handshake_timeout", "model_switch", "reset"]) {
      expect(
        BotAuditEventSchema.safeParse({
          kind: "error",
          payload: { scope, code: "handshake_timeout", message: "no response", model: "claude-bogus" },
        }).success,
      ).toBe(true)
    }
    expect(
      BotAuditEventSchema.safeParse({
        kind: "error",
        payload: { scope: "spawn", code: "ENOENT", message: "not found", model: null },
      }).success,
    ).toBe(true)
  })
  it("rejects an unknown scope and an empty code", () => {
    expect(
      BotAuditEventSchema.safeParse({
        kind: "error",
        payload: { scope: "nope", code: "x", message: "m", model: null },
      }).success,
    ).toBe(false)
    expect(
      BotAuditEventSchema.safeParse({
        kind: "error",
        payload: { scope: "spawn", code: "", message: "m", model: null },
      }).success,
    ).toBe(false)
  })
})

it("accepts supported provider quotas in a ready snapshot and bounds extra entries", () => {
  const providerQuotas = ["claude", "codex-app", "codex-cli", "grok", "cursor"].map((agentBackendId) => ({ agentBackendId, observation: { status: "error", sourceEpoch: "A".repeat(22), code: "unavailable", retryable: false } }))
  expect(HostReadyMessageSchema.safeParse({ type: "ready", runtimeReport: [], providerQuotas }).success).toBe(true)
  expect(HostReadyMessageSchema.safeParse({ type: "ready", runtimeReport: [], providerQuotas: [...providerQuotas, providerQuotas[0]] }).success).toBe(false)
})

it("validates optional 64-hex lowercase deviceFingerprint on ready and activate payloads", () => {
  const validFp = "a1b2c3d4".repeat(8)
  expect(HostReadyMessageSchema.safeParse({ type: "ready", runtimeReport: [], deviceFingerprint: validFp }).success).toBe(true)
  expect(CommunityDaemonActivateRequestSchema.safeParse({ hostname: "mac", platform: "darwin", arch: "arm64", deviceFingerprint: validFp }).success).toBe(true)
  for (const invalid of ["", "abc", "A".repeat(64), "z".repeat(64), "a".repeat(63), "a".repeat(65)]) {
    expect(HostReadyMessageSchema.safeParse({ type: "ready", runtimeReport: [], deviceFingerprint: invalid }).success, invalid).toBe(false)
    expect(CommunityDaemonActivateRequestSchema.safeParse({ hostname: "mac", platform: "darwin", arch: "arm64", deviceFingerprint: invalid }).success, invalid).toBe(false)
  }
})

describe("completed text audit payload", () => {
  const frame = (text: string) => ({
    type: "bot_audit_event", agentId: "bot", event: {
      kind: "text", payload: { text, truncated: false, chars: [...text].length },
    },
  });

  it.each(["a".repeat(1024), "€".repeat(341) + "a", "😀".repeat(256)])("accepts a full 1024-byte Unicode prefix", (text) => {
    expect(HostBotAuditEventFrameSchema.safeParse(frame(text)).success).toBe(true);
  });

  it.each(["a".repeat(1025), "€".repeat(342), "😀".repeat(256) + "a", ""])("rejects text outside the byte budget before server storage", (text) => {
    expect(HostBotAuditEventFrameSchema.safeParse(frame(text)).success).toBe(false);
  });

  it("preserves legacy thinking rows", () => {
    expect(BotAuditEventSchema.safeParse({ kind: "thinking", payload: { text: "legacy", truncated: false, chars: 6 } }).success).toBe(true);
  });
});
