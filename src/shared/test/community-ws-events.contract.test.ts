import { createHash } from "node:crypto"
import { BUSINESS_SCHEMA_VERSION } from "../src/business-schema-version"
import { describe, expect, it } from "vitest"
import { z } from "zod"
import {
  COMMUNITY_BROWSER_EVENT_MAX_BYTES,
  COMMUNITY_BULK_BODY_MAX_BYTES,
  COMMUNITY_USER_TARGET_MAX_BYTES,
  CommunityWsEventSchema,
  WS_EVENTS,
  decodeCommunityBrowserEvent,
  validateCommunityWsEvent,
  encodeCommunityBrowserEvent,
  isCommunityEventCandidate,
  isCommunityEventType,
  isValidCommunityUserTarget,
  utf8ByteLength,
  type CommunityBotAuditEvent,
  type CommunityMessageCreate,
  type CommunityWsEvent,
} from "../src/community/ws-events"
import { parseMessageDeliveryBatch } from "../src/community/message-delivery"
import { communityWsEventFixtures, communityResourceMessageFixture, communityResourceChannelFixture, requiredFixturePaths } from "./community-ws-events.fixtures"

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function withoutPath(event: CommunityWsEvent, path: readonly string[]): unknown {
  const copy = clone(event) as unknown as Record<string, unknown>
  let target = copy
  for (const segment of path.slice(0, -1)) target = target[segment] as Record<string, unknown>
  delete target[path[path.length - 1]]
  return copy
}

function maximizePadding<T extends CommunityWsEvent>(factory: (padding: string) => T): {
  event: T
  body: string
  byteLength: number
} {
  let low = 0
  let high = COMMUNITY_BROWSER_EVENT_MAX_BYTES
  let best: { event: T; body: string; byteLength: number } | null = null
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const encoded = encodeCommunityBrowserEvent(factory("x".repeat(mid)))
    if (encoded.ok) {
      best = { event: factory("x".repeat(mid)), body: encoded.body, byteLength: encoded.byteLength }
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  if (!best) throw new Error("fixture cannot fit")
  return best
}

function worstEscapingTarget(index: number): string {
  const chars = Array.from({ length: COMMUNITY_USER_TARGET_MAX_BYTES }, () => "\u0000")
  let cursor = index
  for (let offset = 1; offset <= 4; offset += 1) {
    chars[chars.length - offset] = String.fromCharCode(cursor % 8)
    cursor = Math.floor(cursor / 8)
  }
  return chars.join("")
}

describe("Community browser event runtime contract", () => {
  const fixtures = Object.values(communityWsEventFixtures)
  const names = Object.values(WS_EVENTS).sort()

  it("locks the exact 69-event inventory", () => {
    expect(names).toHaveLength(69)
    expect(Object.keys(communityWsEventFixtures).sort()).toEqual(names)
    expect(Object.keys(requiredFixturePaths).sort()).toEqual(names)
  })

  it("decodes and canonically encodes all 48 current event fixtures", () => {
    for (const fixture of fixtures) {
      expect(validateCommunityWsEvent(fixture)).toEqual({ ok: true, event: fixture })
      const encoded = encodeCommunityBrowserEvent(fixture)
      expect(encoded.ok).toBe(true)
      if (!encoded.ok) continue
      expect(encoded.event).toEqual(fixture)
      expect(encoded.event).not.toHaveProperty("contractVersion")
      expect(JSON.parse(encoded.body)).toEqual({ ...fixture, schemaVersion: BUSINESS_SCHEMA_VERSION })
      expect(decodeCommunityBrowserEvent(JSON.parse(encoded.body))).toEqual({ ok: true, event: fixture })
      expect(decodeCommunityBrowserEvent(encoded.envelope)).toEqual({ ok: true, event: fixture })
      expect(decodeCommunityBrowserEvent(fixture).ok).toBe(false)
    }
  })

  it("accepts daemon-accepted turn interrupts as live bot audit events", () => {
    const event = {
      ...communityWsEventFixtures["community:bot.audit_event"],
      kind: "turn_interrupt",
      payload: { status: "accepted" },
    }
    expect(validateCommunityWsEvent(event)).toEqual({ ok: true, event })
  })

  it("rejects missing fields or extra payload on every event", () => {
    for (const fixture of fixtures) {
      const path = requiredFixturePaths[fixture.type]
      const corrupted = path.length ? withoutPath(fixture, path) : { ...fixture, entries: [] }
      expect(validateCommunityWsEvent(corrupted)).toMatchObject({
        ok: false,
        reason: "invalid-payload",
        type: fixture.type,
      })
    }
  })

  it("uses a bounded read-state dirty hint instead of an account-sized frame", () => {
    expect(validateCommunityWsEvent({
      type: "community:read_state.advanced",
      revision: 4,
      inboxChanged: true,
    })).toMatchObject({ ok: true })
    expect(validateCommunityWsEvent({
      type: "community:inbox.changed",
      revision: 5,
      inboxChanged: true,
      reason: "read_all",
    })).toMatchObject({ ok: true })

    const accountSizedFrame = {
      type: "community:read_state.advanced",
      revision: 4,
      readStates: Array.from({ length: 500 }, (_, index) => ({
        channelId: `channel-${index}-${"c".repeat(72)}`,
        lastReadMessageId: `message-${index}-${"m".repeat(72)}`,
        lastReadAt: "2026-08-24T00:00:00.000Z",
        lastReadSeq: index,
      })),
      inboxChanged: true,
    }
    expect(utf8ByteLength(JSON.stringify(accountSizedFrame)))
      .toBeGreaterThan(COMMUNITY_BROWSER_EVENT_MAX_BYTES)
    expect(validateCommunityWsEvent(accountSizedFrame))
      .toMatchObject({ ok: false, reason: "invalid-payload" })
    const encodedHint = encodeCommunityBrowserEvent({
      type: "community:read_state.advanced",
      revision: 4,
      inboxChanged: true,
    })
    expect(encodedHint).toMatchObject({ ok: true })
    if (encodedHint.ok) expect(encodedHint.byteLength).toBeLessThan(128)
  })

  it("fails closed for family, removed-version, shape, and strict-key errors", () => {
    expect(validateCommunityWsEvent(null)).toMatchObject({ reason: "non-object" })
    expect(validateCommunityWsEvent([])).toMatchObject({ reason: "non-object" })
    expect(validateCommunityWsEvent({})).toMatchObject({ reason: "missing-type" })
    expect(validateCommunityWsEvent({ type: "task.messages" })).toMatchObject({ reason: "wrong-family" })
    expect(validateCommunityWsEvent({ type: "community:future" })).toMatchObject({ reason: "unknown-community-type" })
    expect(validateCommunityWsEvent({ ...fixtures[0], contractVersion: 1 }))
      .toMatchObject({ reason: "invalid-payload" })
    expect(encodeCommunityBrowserEvent({ ...fixtures[0], contractVersion: 1 }))
      .toMatchObject({ ok: false, reason: "invalid-payload" })
    expect(validateCommunityWsEvent({ ...fixtures[0], contractVersion: 2 }))
      .toMatchObject({ reason: "invalid-payload" })
    expect(validateCommunityWsEvent({ ...fixtures[0], extra: true })).toMatchObject({ reason: "invalid-payload" })
    const nestedExtra = clone(communityWsEventFixtures["community:message.create"]) as CommunityMessageCreate & {
      message: CommunityMessageCreate["message"] & { extra: boolean }
    }
    nestedExtra.message.extra = true
    expect(validateCommunityWsEvent(nestedExtra)).toEqual({
      ok: true,
      event: communityWsEventFixtures["community:message.create"],
    })
    expect(validateCommunityWsEvent({
      type: "community:message.edited",
      channelId: "child",
      messageId: "message",
      content: "title",
      parentChannelId: "forum",
    })).toMatchObject({ reason: "unknown-community-type" })
  })

  it("validates full reply targets before a message event can publish any resource", () => {
    const base = communityWsEventFixtures["community:message.create"]
    const target = { ...base.message, id: "target", replyToId: null }
    const event = { ...base, message: { ...base.message, replyToId: target.id }, relatedMessages: [target] }
    expect(CommunityWsEventSchema.parse(event)).toEqual(event)
    for (const relatedMessages of [
      [{ ...target, channelId: "foreign" }], [{ ...target, id: "unrelated" }], [target, target], [event.message],
      [target, { ...target, id: "second-level" }],
    ]) expect(CommunityWsEventSchema.safeParse({ ...event, relatedMessages }).success).toBe(false)
  })

  it("keeps exact and candidate guards distinct", () => {
    expect(isCommunityEventType("community:message.create")).toBe(true)
    expect(isCommunityEventType("community:future")).toBe(false)
    expect(isCommunityEventCandidate({ type: "community:future" })).toBe(true)
    expect(isCommunityEventCandidate({ type: "task.messages" })).toBe(false)
  })

  it("accepts the fattest legal message and audit fixtures without truncation", () => {
    const message = maximizePadding<CommunityMessageCreate>((padding) => ({
      ...communityWsEventFixtures["community:message.create"],
      message: {
        ...communityWsEventFixtures["community:message.create"].message,
        content: "m".repeat(4000),
        attachments: Array.from({ length: 10 }, (_, index) => ({
          id: `attachment-${index}`,
          name: `file-${index}.txt`, thumbnailUrl: null, width: null, height: null,
          url: `/api/community/channels/channel-1/attachments/attachment-${index}`,
          contentType: "text/plain",
          sizeBytes: 25 * 1024 * 1024,
        })),
        embeds: [{ padding }],
      },
    }))
    const audit = maximizePadding<CommunityBotAuditEvent>((padding) => ({
      ...communityWsEventFixtures["community:bot.audit_event"],
      kind: "thinking",
      payload: { text: "t".repeat(4096), padding },
    }))
    expect(message.byteLength).toBe(COMMUNITY_BROWSER_EVENT_MAX_BYTES)
    expect(audit.byteLength).toBe(COMMUNITY_BROWSER_EVENT_MAX_BYTES)
    expect(JSON.parse(message.body).message.content).toHaveLength(4000)
    expect(JSON.parse(message.body).message.attachments).toHaveLength(10)
    expect(CommunityWsEventSchema.safeParse(message.event).success).toBe(true)
    expect(CommunityWsEventSchema.safeParse(audit.event).success).toBe(true)
    expect(encodeCommunityBrowserEvent({
      ...message.event,
      message: { ...message.event.message, embeds: [{ padding: `${(message.event.message.embeds?.[0] as { padding: string }).padding}x` }] },
    })).toMatchObject({ ok: false, reason: "oversized", byteLength: COMMUNITY_BROWSER_EVENT_MAX_BYTES + 1 })
  })

  it("locks UTF-8 target boundaries and the strict bulk formula", () => {
    const uuid = "123e4567-e89b-12d3-a456-426614174000"
    expect(isValidCommunityUserTarget("a".repeat(32))).toBe(true)
    expect(isValidCommunityUserTarget(uuid)).toBe(true)
    expect(isValidCommunityUserTarget("é".repeat(64))).toBe(true)
    expect(isValidCommunityUserTarget("é".repeat(64) + "a")).toBe(false)
    expect(isValidCommunityUserTarget("")).toBe(false)
    expect(isValidCommunityUserTarget("a".repeat(128))).toBe(true)
    expect(isValidCommunityUserTarget("a".repeat(129))).toBe(false)
    expect(isValidCommunityUserTarget("\ud800")).toBe(false)
    expect(isValidCommunityUserTarget("\udfff")).toBe(false)
    expect(isValidCommunityUserTarget("\ud83d\ude00")).toBe(true)

    const targets = Array.from({ length: 1000 }, (_, index) => worstEscapingTarget(index))
    expect(new Set(targets).size).toBe(1000)
    expect(targets.every((target) => utf8ByteLength(target) === 128)).toBe(true)
    expect(targets.every((target) => utf8ByteLength(JSON.stringify(target)) === 770)).toBe(true)
    const emptyEventBody = JSON.stringify({
      userIds: targets,
      message: {},
      excludeUserId: worstEscapingTarget(1000),
    })
    expect(utf8ByteLength(emptyEventBody)).toBe(771_813)
    expect(utf8ByteLength(emptyEventBody) + COMMUNITY_BROWSER_EVENT_MAX_BYTES - 2)
      .toBe(COMMUNITY_BULK_BODY_MAX_BYTES)
  })
})


describe("current full-resource browser events", () => {
  it("admits child resources only with matching parent identities", () => {
    const event = { type: "community:channel.child_create", parentChannelId: "parent", parentMessageId: "opener", channel: {
      ...communityResourceChannelFixture, id: "thread", type: "thread", parentChannelId: "parent", parentMessageId: "opener",
    } }
    expect(validateCommunityWsEvent(event, BUSINESS_SCHEMA_VERSION)).toEqual({ ok: true, event })
    const { parentMessageId: _parentMessageId, ...withoutOpenerClaim } = event
    expect(validateCommunityWsEvent(withoutOpenerClaim, BUSINESS_SCHEMA_VERSION)).toEqual({ ok: true, event: withoutOpenerClaim })
    for (const fields of [{ parentChannelId: "other" }, { parentMessageId: "other" }]) {
      expect(validateCommunityWsEvent({ ...event, ...fields }, BUSINESS_SCHEMA_VERSION)).toMatchObject({ ok: false, reason: "invalid-payload" })
    }
  })
  it("requires a positive avatar version on a current identity update", () => {
    const event = { type: WS_EVENTS.IDENTITY_UPDATE, userId: "user-1", avatar: null, avatarVersion: 1 }
    expect(validateCommunityWsEvent(event, BUSINESS_SCHEMA_VERSION)).toEqual({ ok: true, event })
    for (const avatarVersion of [0, -1, 0.5]) {
      expect(validateCommunityWsEvent({ ...event, avatarVersion }, BUSINESS_SCHEMA_VERSION)).toMatchObject({ ok: false, reason: "invalid-payload" })
    }
  })
  it("requires full resources on create and preserves partial deltas", () => {
    expect(validateCommunityWsEvent(communityResourceMessageFixture, BUSINESS_SCHEMA_VERSION)).toEqual({ ok: true, event: communityResourceMessageFixture })
    expect(validateCommunityWsEvent(communityResourceMessageFixture, 2).ok).toBe(false)
    expect(validateCommunityWsEvent({ ...communityWsEventFixtures["community:message.create"], message: { id: "message-1", content: "weak" } }, BUSINESS_SCHEMA_VERSION).ok).toBe(false)
    expect(validateCommunityWsEvent({ ...communityResourceMessageFixture, channelId: "other" }, BUSINESS_SCHEMA_VERSION).ok).toBe(false)
    const create = { type: WS_EVENTS.CHANNEL_CREATE, serverId: "server-1", channel: communityResourceChannelFixture }
    expect(validateCommunityWsEvent(create, BUSINESS_SCHEMA_VERSION)).toEqual({ ok: true, event: create })
    expect(validateCommunityWsEvent({ ...create, serverId: "other" }, BUSINESS_SCHEMA_VERSION).ok).toBe(false)
    expect(validateCommunityWsEvent({ ...create, channel: { id: "channel-1", name: "Channel", type: "text" } }, BUSINESS_SCHEMA_VERSION).ok).toBe(false)
    const delta = { type: WS_EVENTS.CHANNEL_UPDATE, serverId: "server-1", channelId: "channel-1", changes: { name: "Renamed" } }
    expect(validateCommunityWsEvent(delta, BUSINESS_SCHEMA_VERSION)).toEqual({ ok: true, event: delta })
    const encoded = encodeCommunityBrowserEvent(communityResourceMessageFixture, BUSINESS_SCHEMA_VERSION)
    expect(encoded.ok).toBe(true)
    if (encoded.ok) expect(encoded.byteLength).toBe(utf8ByteLength(encoded.body))
    expect(encodeCommunityBrowserEvent({ ...communityResourceMessageFixture, message: { ...communityResourceMessageFixture.message, content: "😀".repeat(COMMUNITY_BROWSER_EVENT_MAX_BYTES) } }, BUSINESS_SCHEMA_VERSION).ok).toBe(false)
  })
})

const UNORDERED_SCHEMA_ARRAY_KEYS = new Set(["anyOf", "oneOf", "allOf", "required", "enum", "type"])

function compareCodePoint(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function canonicalizeSchemaValue(value: unknown, parentKey?: string): unknown {
  if (Array.isArray(value)) {
    const normalized = value.map((item) => canonicalizeSchemaValue(item))
    if (parentKey && UNORDERED_SCHEMA_ARRAY_KEYS.has(parentKey)) {
      return normalized.sort((left, right) => compareCodePoint(JSON.stringify(left), JSON.stringify(right)))
    }
    return normalized
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(record)
        .sort(compareCodePoint)
        .filter((key) => record[key] !== undefined)
        .map((key) => [key, canonicalizeSchemaValue(record[key], key)]),
    )
  }
  return value
}

function computeCommunityWsContractFingerprint(schema: z.ZodType): string {
  const jsonSchema = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    io: "input",
    reused: "inline",
    unrepresentable: "throw",
  })
  const canonical = JSON.stringify(canonicalizeSchemaValue(jsonSchema))
  return createHash("sha256").update(canonical).digest("hex")
}

// Contract rule: any breaking wire-schema change in CommunityWsEventSchema (including nested
// resource/payload sub-schemas) MUST bump BUSINESS_SCHEMA_VERSION before updating this lock.
// Purely additive standalone events (e.g. community:machine.update_status, community:machine_accounts
// including additive reactive-only pool enum members devin/opencode gated behind accounts-v1-reactive)
// require WS-DO to deploy before daemon so 5-pool validation and capability gating are live first;
// pre-reload v25/v26 browser tabs harmlessly drop 5-pool events until reload, and purely additive
// optional fields inside non-strict z.object sub-schemas (e.g. m.thread.{creatorId, createdAt, archived},
// m.authorRole) are cleanly stripped by N-1 v26 browsers without forcing a fleet-wide HTTP 426 hard reload.
// Removing retired zero-producer events (community:work.stream, community:work_thread.updated) and
// zero-producer retired workbench fields (runningWorkThreads under non-strict bot.runtime_snapshot,
// m.authorRole, and channel type "work_thread") after all WS-DO/API emitters were retired is similarly
// rolling-safe without bumping v26. Standalone community:bot.context_usage is purely additive and
// ignored by unrefreshed N-1 v26 browsers without altering strict OwnedBotRuntimeEntrySchema.
// Standalone community:friend.unblock and community:message_mark.changed are purely additive,
// member.kind lives on non-strict communityMemberJoinSchema.member (stripped by N-1 v26 browsers),
// optional serverId lives on non-strict communityProfileUpdateSchema (stripped by N-1 v26 browsers),
// optional email lives on non-strict MachineAccountSummarySchema (stripped by N-1 v26 browsers),
// optional emailSendApproval on community:message.updated had zero N-1 emitter,
// the 6 additive managed-slot DAEMON_UPDATE_STATUS_CODES deploy ws-do + web before daemon,
// retired community:page.state_updated has zero producer once PUT /:id/state is removed,
// standalone owner-only community:owner.security_{blocks_snapshot,block,blocks_cleared,changed}
// are purely additive under v26 (zero N-1 producer, harmlessly dropped by unrefreshed v26 browser tabs),
// additive provider "gmail" on community:bot.im_status deploys ws-do + web before daemon (zero N-1 emitter),
// and standalone human-only community:user.feedback_reply is purely additive under v26 (zero N-1 producer).
const LOCKED_COMMUNITY_WS_CONTRACT = {
  version: 26,
  fingerprint: "7c378f90279f904affd468c544f0607f876012a4210e2cb625bc357202ad3bd1",
} as const

function assertCommunityWsContractLock(
  actualVersion: number,
  actualFingerprint: string,
  locked: { readonly version: number; readonly fingerprint: string },
): void {
  if (actualVersion === locked.version && actualFingerprint === locked.fingerprint) return
  if (actualVersion < locked.version) {
    throw new Error(
      `BUSINESS_SCHEMA_VERSION (${actualVersion}) regressed below LOCKED_COMMUNITY_WS_CONTRACT.version (${locked.version}). BUSINESS_SCHEMA_VERSION must increase monotonically.`,
    )
  }
  if (actualVersion === locked.version) {
    throw new Error(
      `CommunityWsEventSchema fingerprint changed (${locked.fingerprint} -> ${actualFingerprint}) while BUSINESS_SCHEMA_VERSION is still ${actualVersion}. Bump BUSINESS_SCHEMA_VERSION in src/shared/src/business-schema-version.ts before updating LOCKED_COMMUNITY_WS_CONTRACT.`,
    )
  }
  throw new Error(
    `BUSINESS_SCHEMA_VERSION (${actualVersion}) does not match LOCKED_COMMUNITY_WS_CONTRACT.version (${locked.version}). Update LOCKED_COMMUNITY_WS_CONTRACT to { version: ${actualVersion}, fingerprint: "${actualFingerprint}" }.`,
  )
}

it("model change hints exclude telemetry and require the current schema", () => {
  const hint = communityWsEventFixtures["community:bot.model_changed"]
  const encoded = encodeCommunityBrowserEvent(hint)
  if (!encoded.ok) throw new Error("invalid current fixture")
  expect(decodeCommunityBrowserEvent(encoded.envelope)).toEqual({ ok: true, event: hint })
  expect(decodeCommunityBrowserEvent({ ...hint, schemaVersion: BUSINESS_SCHEMA_VERSION - 1 }).ok).toBe(false)
  for (const extra of [{ model: "private" }, { sessionId: "session" }, { runtimeConfigRevision: -1 }]) {
    expect(validateCommunityWsEvent({ ...hint, ...extra }).ok).toBe(false)
  }
})

it("current server rail hints carry no order or account payload; old versions reject", () => {
  const hint = { type: "community:server_rail.changed" }
  const encoded = encodeCommunityBrowserEvent(hint)
  if (!encoded.ok) throw new Error("invalid current fixture")
  expect(decodeCommunityBrowserEvent(encoded.envelope)).toEqual({ ok: true, event: hint })
  for (const version of [1, 2, 3, BUSINESS_SCHEMA_VERSION - 1]) expect(decodeCommunityBrowserEvent({ ...hint, schemaVersion: version }).ok).toBe(false)
  for (const extra of [{ entries: [] }, { userId: "other" }]) expect(validateCommunityWsEvent({ ...hint, ...extra }).ok).toBe(false)
})

describe("Community WS schema fingerprint ↔ BUSINESS_SCHEMA_VERSION lock", () => {
  it("locks the runtime CommunityWsEventSchema fingerprint to BUSINESS_SCHEMA_VERSION", () => {
    const fingerprint = computeCommunityWsContractFingerprint(CommunityWsEventSchema)
    assertCommunityWsContractLock(BUSINESS_SCHEMA_VERSION, fingerprint, LOCKED_COMMUNITY_WS_CONTRACT)
  })

  it("changes fingerprint on wire-breaking or structural schema mutations and stays stable across key/arm reordering", () => {
    const nestedBase = z.strictObject({ id: z.string().min(1), role: z.enum(["member", "admin"]) })
    const eventA = z.strictObject({ type: z.literal("a"), item: nestedBase, count: z.number().int().positive() })
    const eventB = z.strictObject({ type: z.literal("b"), note: z.string().nullable().optional() })
    const baseUnion = z.discriminatedUnion("type", [eventA, eventB])
    const baseFp = computeCommunityWsContractFingerprint(baseUnion)

    const reorderedUnion = z.discriminatedUnion("type", [
      z.strictObject({ note: z.union([z.null(), z.string()]).optional(), type: z.literal("b") }),
      z.strictObject({ count: z.number().int().positive(), type: z.literal("a"), item: z.strictObject({ role: z.enum(["admin", "member"]), id: z.string().min(1) }) }),
    ])
    expect(computeCommunityWsContractFingerprint(reorderedUnion)).toBe(baseFp)

    const addedOptionalField = z.discriminatedUnion("type", [
      eventA.extend({ extraFlag: z.boolean().optional() }),
      eventB,
    ])
    expect(computeCommunityWsContractFingerprint(addedOptionalField)).not.toBe(baseFp)

    const nonStrictVariant = z.discriminatedUnion("type", [
      z.object({ type: z.literal("a"), item: nestedBase, count: z.number().int().positive() }),
      eventB,
    ])
    expect(computeCommunityWsContractFingerprint(nonStrictVariant)).not.toBe(baseFp)

    const nestedFieldChanged = z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("a"), item: z.strictObject({ id: z.string().min(1), role: z.enum(["member", "admin", "owner"]) }), count: z.number().int().positive() }),
      eventB,
    ])
    expect(computeCommunityWsContractFingerprint(nestedFieldChanged)).not.toBe(baseFp)

    const requiredVsOptionalChanged = z.discriminatedUnion("type", [
      eventA,
      z.strictObject({ type: z.literal("b"), note: z.string().nullable() }),
    ])
    expect(computeCommunityWsContractFingerprint(requiredVsOptionalChanged)).not.toBe(baseFp)

    const boundChanged = z.discriminatedUnion("type", [
      z.strictObject({ type: z.literal("a"), item: nestedBase, count: z.number().int().nonnegative() }),
      eventB,
    ])
    expect(computeCommunityWsContractFingerprint(boundChanged)).not.toBe(baseFp)
  })

  it("reports actionable errors for drift, downgrade, and unrepresentable schema types", () => {
    expect(() => assertCommunityWsContractLock(11, "deadbeef", { version: 11, fingerprint: "cafebabe" }))
      .toThrow(/Bump BUSINESS_SCHEMA_VERSION/)
    expect(() => assertCommunityWsContractLock(12, "deadbeef", { version: 11, fingerprint: "cafebabe" }))
      .toThrow(/Update LOCKED_COMMUNITY_WS_CONTRACT/)
    expect(() => assertCommunityWsContractLock(10, "cafebabe", { version: 11, fingerprint: "cafebabe" }))
      .toThrow(/regressed below/)
    expect(() => computeCommunityWsContractFingerprint(z.strictObject({ at: z.date() })))
      .toThrow()
  })
})

it("locks v12 bot typing, scoped presence snapshot, and status.update isBot contracts", () => {
  expect(validateCommunityWsEvent({
    type: WS_EVENTS.TYPING_START,
    channelId: "ch-1",
    userId: "bot-1",
    name: "Coder",
    discriminator: "3041",
    isBot: true,
    ttlMs: 30_000,
  })).toMatchObject({ ok: true })
  expect(validateCommunityWsEvent({
    type: WS_EVENTS.TYPING_START,
    channelId: "ch-1",
    userId: "bot-1",
    ttlMs: 60_001,
  })).toMatchObject({ ok: false, reason: "invalid-payload" })

  expect(validateCommunityWsEvent({
    type: WS_EVENTS.PRESENCE_SNAPSHOT,
    onlineUserIds: ["u-1", "bot-1"],
    scope: "server",
    serverId: "srv-1",
    scopeUserIds: ["bot-1", "bot-2"],
    botStatuses: [{ userId: "bot-1", statusEmoji: "⚡", statusText: "Working on it" }],
  })).toMatchObject({ ok: true })
  expect(validateCommunityWsEvent({
    type: WS_EVENTS.PRESENCE_SNAPSHOT,
    onlineUserIds: ["u-1"],
    scope: "direct",
    scopeUserIds: ["bot-1"],
    botStatuses: [],
  })).toMatchObject({ ok: true })

  expect(validateCommunityWsEvent({
    type: WS_EVENTS.STATUS_UPDATE,
    userId: "bot-1",
    statusEmoji: "⚡",
    statusText: "Working on it",
    isBot: true,
  })).toMatchObject({ ok: true })
  expect(validateCommunityWsEvent({
    type: WS_EVENTS.STATUS_UPDATE,
    userId: "human-1",
    statusEmoji: "🔥",
    statusText: "In the zone",
  })).toMatchObject({ ok: true })
  expect(validateCommunityWsEvent({
    type: WS_EVENTS.STATUS_UPDATE,
    userId: "human-1",
    statusEmoji: "🔥",
    statusText: "In the zone",
    isBot: false,
  })).toMatchObject({ ok: false, reason: "invalid-payload" })
})

it("keeps community:machine.update_status standalone and outside message-delivery batches for N-1 rolling compatibility", () => {
  const statusFixture = communityWsEventFixtures[WS_EVENTS.MACHINE_UPDATE_STATUS]
  expect(isCommunityEventType(WS_EVENTS.MACHINE_UPDATE_STATUS)).toBe(true)
  expect(validateCommunityWsEvent(statusFixture)).toEqual({ ok: true, event: statusFixture })

  // Unknown standalone community event types (how N-1 v25 browsers see a newly added event) are cleanly rejected without throwing.
  expect(isCommunityEventType("community:machine.future_status")).toBe(false)
  expect(decodeCommunityBrowserEvent({
    type: "community:machine.future_status",
    schemaVersion: BUSINESS_SCHEMA_VERSION,
    machineId: "cm_1",
  })).toMatchObject({ ok: false, reason: "unknown-community-type" })

  // Must never be embedded inside a MessageDeliveryBatch.
  expect(parseMessageDeliveryBatch({
    communityContract: BUSINESS_SCHEMA_VERSION,
    messageId: "msg-1",
    messageEvent: statusFixture,
    contentUserIds: ["u-1"],
    unreadPlainUserIds: [],
    unreadMentionUserIds: [],
    mentionUserIds: [],
  })).toEqual({ ok: false, reason: "invalid-payload" })

  // Purely additive community:machine_accounts stays standalone, strips N+1 extra fields, and stays outside MessageDeliveryBatch.
  const accountsFixture = communityWsEventFixtures[WS_EVENTS.MACHINE_ACCOUNTS]
  expect(isCommunityEventType(WS_EVENTS.MACHINE_ACCOUNTS)).toBe(true)
  expect(validateCommunityWsEvent(accountsFixture)).toEqual({ ok: true, event: accountsFixture })
  expect(
    validateCommunityWsEvent({
      ...accountsFixture,
      futureTopLevel: "strip",
      snapshot: { ...accountsFixture.snapshot, futureNested: "strip" },
    }),
  ).toEqual({ ok: true, event: accountsFixture })
  const { requestId: _omitReqId, ...unsolicitedAccounts } = accountsFixture
  expect(validateCommunityWsEvent(unsolicitedAccounts)).toEqual({ ok: true, event: unsolicitedAccounts })
  expect(parseMessageDeliveryBatch({
    communityContract: BUSINESS_SCHEMA_VERSION,
    messageId: "msg-2",
    messageEvent: accountsFixture,
    contentUserIds: ["u-1"],
    unreadPlainUserIds: [],
    unreadMentionUserIds: [],
    mentionUserIds: [],
  })).toEqual({ ok: false, reason: "invalid-payload" })
})

it("keeps m.thread optional enrichment fields N-1 rolling-compatible under v26", () => {
  const baseMsgEvent = clone(communityWsEventFixtures[WS_EVENTS.MESSAGE_CREATE]) as CommunityMessageCreate
  const legacyThread = { id: "th_1", name: "Bug", messageCount: 2, lastReplyAt: "2026-12-21T00:00:01.000Z" }
  const enrichedThread = {
    ...legacyThread,
    creatorId: "u_1",
    createdAt: "2026-12-21T00:00:00.000Z",
    archived: false,
    futureAdditiveField: "ignored-by-non-strict-z-object",
  }

  const legacyRes = validateCommunityWsEvent({
    ...baseMsgEvent,
    message: { ...baseMsgEvent.message, thread: legacyThread },
  })
  expect(legacyRes.ok).toBe(true)

  const enrichedRes = validateCommunityWsEvent({
    ...baseMsgEvent,
    message: { ...baseMsgEvent.message, thread: enrichedThread },
  })
  expect(enrichedRes.ok).toBe(true)
  if (enrichedRes.ok && enrichedRes.event.type === WS_EVENTS.MESSAGE_CREATE) {
    expect(enrichedRes.event.message.thread).toEqual({
      ...legacyThread,
      creatorId: "u_1",
      createdAt: "2026-12-21T00:00:00.000Z",
      archived: false,
    })
    expect("futureAdditiveField" in (enrichedRes.event.message.thread ?? {})).toBe(false)
  }
})

it("tolerates and strips legacy v0.1.121 runningWorkThreads and m.authorRole under v26", () => {
  const snapshotFixture = communityWsEventFixtures[WS_EVENTS.BOT_RUNTIME_SNAPSHOT]
  const legacySnapshot = validateCommunityWsEvent({
    ...snapshotFixture,
    runningWorkThreads: [
      {
        channelId: "wt-1",
        title: "Legacy task",
        projectId: "proj-1",
        projectName: "alook",
        updatedAt: "2026-01-01T00:00:05.000Z",
        lastMessageAt: "2026-01-01T00:00:05.000Z",
      },
    ],
  })
  expect(legacySnapshot).toEqual({ ok: true, event: snapshotFixture })

  const baseMsgEvent = clone(communityWsEventFixtures[WS_EVENTS.MESSAGE_CREATE]) as CommunityMessageCreate
  const legacyMsgEvent = validateCommunityWsEvent({
    ...baseMsgEvent,
    message: { ...baseMsgEvent.message, authorRole: "work_agent", futureAdditiveField: "strip" },
  })
  expect(legacyMsgEvent.ok).toBe(true)
  if (legacyMsgEvent.ok && legacyMsgEvent.event.type === WS_EVENTS.MESSAGE_CREATE) {
    expect("authorRole" in legacyMsgEvent.event.message).toBe(false)
    expect("futureAdditiveField" in legacyMsgEvent.event.message).toBe(false)
  }
})

it("keeps standalone owner security block events N<->N+1 rolling-safe under v26", () => {
  expect(BUSINESS_SCHEMA_VERSION).toBe(26)
  for (const type of [
    WS_EVENTS.OWNER_SECURITY_BLOCKS_SNAPSHOT,
    WS_EVENTS.OWNER_SECURITY_BLOCK,
    WS_EVENTS.OWNER_SECURITY_BLOCKS_CLEARED,
    WS_EVENTS.OWNER_SECURITY_CHANGED,
    WS_EVENTS.USER_FEEDBACK_REPLY,
  ] as const) {
    const fixture = communityWsEventFixtures[type]
    const encoded = encodeCommunityBrowserEvent(fixture)
    expect(encoded.ok).toBe(true)
    if (!encoded.ok) continue
    expect(JSON.parse(encoded.body)).toMatchObject({ type, schemaVersion: 26 })
    expect(decodeCommunityBrowserEvent(encoded.envelope)).toEqual({ ok: true, event: fixture })
    expect(decodeCommunityBrowserEvent({ ...fixture, schemaVersion: 25 }).ok).toBe(false)
    expect(validateCommunityWsEvent({ ...fixture, unexpectedExtraField: true }).ok).toBe(false)
  }
  const emptySnapshot = { type: WS_EVENTS.OWNER_SECURITY_BLOCKS_SNAPSHOT, items: [] }
  expect(validateCommunityWsEvent(emptySnapshot)).toEqual({ ok: true, event: emptySnapshot })
})

it("encodes and decodes community:bot.im_status for both gmail and wechat providers (P1-1)", () => {
  const gmailExpired = {
    type: WS_EVENTS.BOT_IM_STATUS,
    machineId: "cm_1",
    botId: "bot_1",
    triggerId: "bwh_gm_1",
    provider: "gmail" as const,
    status: "session_expired" as const,
    botAccountLabel: "owner@gmail.com",
    error: "Gmail sign-in expired. Please reconnect with Google.",
  }
  const encodedGmail = encodeCommunityBrowserEvent(gmailExpired)
  expect(encodedGmail.ok).toBe(true)
  if (encodedGmail.ok) {
    expect(decodeCommunityBrowserEvent(encodedGmail.envelope)).toEqual({ ok: true, event: gmailExpired })
  }

  const wechatStatus = communityWsEventFixtures[WS_EVENTS.BOT_IM_STATUS]
  expect(encodeCommunityBrowserEvent(wechatStatus).ok).toBe(true)
  expect(validateCommunityWsEvent({ ...gmailExpired, provider: "telegram" }).ok).toBe(false)
})
