import { describe, expect, it } from "vitest"
import { parseQueueTask, parseQueueTaskBatch, queueTaskIdentity } from "../../src/community/queue-task"
import {
  DESKTOP_ACTIVE_TTL_MS,
  isUserWsClientActivityFrame,
  isUserWsClientKind,
  isUserWsDesktopRoleFrame,
  MOBILE_PUSH_DESKTOP_DEFER_SECONDS,
  USER_WS_CLIENT_ACTIVITY_EVENT,
  USER_WS_DESKTOP_ROLE_EVENT,
} from "../../src/contracts/user-ws-validation"

describe("parseQueueTask", () => {
  it.each([
    {
      name: "v1 bot-wake",
      value: { version: 1, kind: "bot-wake", messageId: "message-1", botUserId: "bot-1" },
      source: "v1",
    },
  ])("accepts a valid $name task", ({ value, source }) => {
    expect(parseQueueTask(value)).toEqual({
      ok: true,
      source,
      task: {
        version: 1,
        kind: "bot-wake",
        messageId: "message-1",
        botUserId: "bot-1",
      },
    })
  })

  it.each([
    { name: "unversioned old wake", value: { messageId: "message-1", botUserId: "bot-1" } },
    { name: "null", value: null },
    { name: "array", value: [] },
    { name: "primitive", value: "wake" },
    { name: "missing legacy key", value: { messageId: "message-1" } },
    { name: "extra legacy key", value: { messageId: "message-1", botUserId: "bot-1", extra: true } },
    { name: "empty message ID", value: { messageId: "", botUserId: "bot-1" } },
    { name: "blank bot ID", value: { messageId: "message-1", botUserId: "   " } },
    { name: "missing version", value: { kind: "bot-wake", messageId: "message-1", botUserId: "bot-1" } },
    { name: "non-number version", value: { version: "1", kind: "bot-wake", messageId: "message-1", botUserId: "bot-1" } },
    { name: "missing kind", value: { version: 1, messageId: "message-1", botUserId: "bot-1" } },
    { name: "extra v1 key", value: { version: 1, kind: "bot-wake", messageId: "message-1", botUserId: "bot-1", extra: true } },
    { name: "wrong v1 recipient key", value: { version: 1, kind: "bot-wake", messageId: "message-1", userId: "bot-1" } },
    { name: "malformed mobile-push", value: { version: 1, kind: "mobile-push", messageId: "message-1", userId: "" } },
  ])("rejects malformed input: $name", ({ value }) => {
    expect(parseQueueTask(value)).toEqual({ ok: false, reason: "malformed" })
  })

  it("classifies unsupported versions", () => {
    expect(parseQueueTask({
      version: 2,
      kind: "bot-wake",
      messageId: "message-1",
      botUserId: "bot-1",
    })).toEqual({ ok: false, reason: "unsupported_version" })
  })

  it("classifies unknown v1 task kinds", () => {
    expect(parseQueueTask({
      version: 1,
      kind: "email",
      messageId: "message-1",
      userId: "user-1",
    })).toEqual({ ok: false, reason: "unknown_kind" })
  })

  it("accepts an exact mobile-push task", () => {
    expect(parseQueueTask({
      version: 1,
      kind: "mobile-push",
      messageId: "message-1",
      userId: "user-1",
    })).toEqual({
      ok: true,
      source: "v1",
      task: {
        version: 1,
        kind: "mobile-push",
        messageId: "message-1",
        userId: "user-1",
      },
    })
  })
})

describe("parseQueueTaskBatch", () => {
  it("accepts the complete current versioned batch", () => {
    expect(parseQueueTaskBatch([
      { version: 1, kind: "bot-wake", messageId: "message-1", botUserId: "bot-1" },
      { version: 1, kind: "bot-wake", messageId: "message-2", botUserId: "bot-2" },
      { version: 1, kind: "mobile-push", messageId: "message-3", userId: "user-3" },
    ])).toEqual({
      ok: true,
      tasks: [
        { version: 1, kind: "bot-wake", messageId: "message-1", botUserId: "bot-1" },
        { version: 1, kind: "bot-wake", messageId: "message-2", botUserId: "bot-2" },
        { version: 1, kind: "mobile-push", messageId: "message-3", userId: "user-3" },
      ],
    })
  })

  it("rejects an unversioned member of a mixed batch without returning migrated tasks", () => {
    expect(parseQueueTaskBatch([
      { version: 1, kind: "bot-wake", messageId: "current", botUserId: "bot" },
      { messageId: "old", botUserId: "bot" },
    ])).toEqual({ ok: false, reason: "malformed", itemIndex: 1 })
  })

  it("reports the first rejected item without returning partial payloads", () => {
    expect(parseQueueTaskBatch([
      { version: 1, kind: "bot-wake", messageId: "message-1", botUserId: "bot-1" },
      { version: 1, kind: "email", messageId: "message-2", userId: "user-2" },
      { version: 1, kind: "bot-wake", messageId: "message-3", botUserId: "bot-3" },
    ])).toEqual({ ok: false, reason: "unknown_kind", itemIndex: 1 })
  })

  it("rejects a non-array body", () => {
    expect(parseQueueTaskBatch({ messageId: "message-1", botUserId: "bot-1" }))
      .toEqual({ ok: false, reason: "malformed", itemIndex: null })
  })
})

it("preserves an installation-scoped mobile retry and rejects empty device identity", () => {
  const task = { version: 1, kind: "mobile-push", messageId: "m", userId: "u", installationId: "device" }
  expect(parseQueueTask(task)).toMatchObject({ ok: true, task })
  expect(parseQueueTask({ ...task, installationId: "" })).toMatchObject({ ok: false })
})

it("accepts optional deferredAfterDesktopActive: true on mobile-push tasks and rejects non-true values", () => {
  const base = { version: 1, kind: "mobile-push", messageId: "m", userId: "u" }
  expect(parseQueueTask({ ...base, deferredAfterDesktopActive: true })).toEqual({
    ok: true,
    source: "v1",
    task: { ...base, deferredAfterDesktopActive: true },
  })
  expect(parseQueueTask({ ...base, installationId: "inst-1", deferredAfterDesktopActive: true })).toEqual({
    ok: true,
    source: "v1",
    task: { ...base, installationId: "inst-1", deferredAfterDesktopActive: true },
  })
  for (const invalid of [false, 1, "true", null, undefined]) {
    expect(parseQueueTask({ ...base, deferredAfterDesktopActive: invalid })).toEqual({
      ok: false,
      reason: "malformed",
    })
  }
})

describe("mobile-push-dismiss queue task contract", () => {
  it("accepts single-conversation and scoped zero-PII dismiss tasks and computes distinct identities", () => {
    const targeted = {
      version: 1 as const,
      kind: "mobile-push-dismiss" as const,
      viewerUserId: "user-1",
      targetId: "ch-1",
      readThroughSeq: 42,
      issuedAtMs: 1_700_000_000_000,
      excludeInstallationId: "123e4567-e89b-42d3-a456-426614174000",
    }
    const scoped = {
      version: 1 as const,
      kind: "mobile-push-dismiss" as const,
      viewerUserId: "user-1",
      scope: "dm" as const,
      issuedAtMs: 1_700_000_000_001,
    }
    expect(parseQueueTask(targeted)).toEqual({ ok: true, source: "v1", task: targeted })
    expect(parseQueueTask(scoped)).toEqual({ ok: true, source: "v1", task: scoped })
    expect(queueTaskIdentity(targeted)).not.toBe(queueTaskIdentity(scoped))
  })

  it.each([
    {
      name: "missing targetId and scope",
      value: { version: 1, kind: "mobile-push-dismiss", viewerUserId: "u1", issuedAtMs: 1 },
    },
    {
      name: "invalid scope",
      value: { version: 1, kind: "mobile-push-dismiss", viewerUserId: "u1", scope: "mentions", issuedAtMs: 1 },
    },
    {
      name: "readThroughSeq without targetId",
      value: {
        version: 1,
        kind: "mobile-push-dismiss",
        viewerUserId: "u1",
        scope: "dm",
        readThroughSeq: 5,
        issuedAtMs: 1,
      },
    },
    {
      name: "non-positive readThroughSeq",
      value: {
        version: 1,
        kind: "mobile-push-dismiss",
        viewerUserId: "u1",
        targetId: "c1",
        readThroughSeq: 0,
        issuedAtMs: 1,
      },
    },
    {
      name: "non-positive issuedAtMs",
      value: { version: 1, kind: "mobile-push-dismiss", viewerUserId: "u1", targetId: "c1", issuedAtMs: 0 },
    },
    {
      name: "empty excludeInstallationId",
      value: {
        version: 1,
        kind: "mobile-push-dismiss",
        viewerUserId: "u1",
        targetId: "c1",
        issuedAtMs: 1,
        excludeInstallationId: "",
      },
    },
    {
      name: "extra PII key",
      value: {
        version: 1,
        kind: "mobile-push-dismiss",
        viewerUserId: "u1",
        targetId: "c1",
        issuedAtMs: 1,
        body: "secret",
      },
    },
  ])("rejects malformed mobile-push-dismiss: $name", ({ value }) => {
    expect(parseQueueTask(value)).toEqual({ ok: false, reason: "malformed" })
  })
})

describe("mobile-live-status queue task contract", () => {
  it("accepts valid mobile-live-status tasks and computes distinct identities", () => {
    const immediate = {
      version: 1 as const,
      kind: "mobile-live-status" as const,
      viewerUserId: "user-1",
      revision: 7,
      issuedAtMs: 1_700_000_000_000,
      urgency: "immediate" as const,
      excludeInstallationId: "123e4567-e89b-42d3-a456-426614174000",
    }
    const minimal = {
      version: 1 as const,
      kind: "mobile-live-status" as const,
      viewerUserId: "user-1",
      revision: 8,
      issuedAtMs: 1_700_000_000_500,
    }
    expect(parseQueueTask(immediate)).toEqual({ ok: true, source: "v1", task: immediate })
    expect(parseQueueTask(minimal)).toEqual({ ok: true, source: "v1", task: minimal })
    expect(queueTaskIdentity(immediate)).not.toBe(queueTaskIdentity(minimal))
  })

  it.each([
    {
      name: "non-positive revision",
      value: { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 0, issuedAtMs: 1 },
    },
    {
      name: "invalid urgency",
      value: {
        version: 1,
        kind: "mobile-live-status",
        viewerUserId: "u1",
        revision: 1,
        issuedAtMs: 1,
        urgency: "urgent",
      },
    },
    {
      name: "empty excludeInstallationId",
      value: {
        version: 1,
        kind: "mobile-live-status",
        viewerUserId: "u1",
        revision: 1,
        issuedAtMs: 1,
        excludeInstallationId: "",
      },
    },
    {
      name: "extra unknown key",
      value: { version: 1, kind: "mobile-live-status", viewerUserId: "u1", revision: 1, issuedAtMs: 1, title: "leak" },
    },
  ])("rejects malformed mobile-live-status: $name", ({ value }) => {
    expect(parseQueueTask(value)).toEqual({ ok: false, reason: "malformed" })
  })
})

describe("user WS client kind & activity contract", () => {
  it("validates allowed clientKind values and rejects unknown values", () => {
    expect(isUserWsClientKind("desktop")).toBe(true)
    expect(isUserWsClientKind("web")).toBe(true)
    expect(isUserWsClientKind("mobile")).toBe(true)
    for (const invalid of ["", "ios", "android", "cli", null, undefined, 123]) {
      expect(isUserWsClientKind(invalid)).toBe(false)
    }
  })

  it("validates strict client.activity frames and exports TTL/defer constants", () => {
    expect(USER_WS_CLIENT_ACTIVITY_EVENT).toBe("client.activity")
    expect(DESKTOP_ACTIVE_TTL_MS).toBe(180_000)
    expect(MOBILE_PUSH_DESKTOP_DEFER_SECONDS).toBe(120)
    expect(isUserWsClientActivityFrame({ type: "client.activity", active: true })).toBe(true)
    expect(isUserWsClientActivityFrame({ type: "client.activity", active: false })).toBe(true)
    for (const invalid of [
      null,
      [],
      { type: "client.activity" },
      { type: "client.activity", active: "true" },
      { type: "client.activity", active: true, extra: 1 },
      { type: "other", active: true },
    ]) {
      expect(isUserWsClientActivityFrame(invalid)).toBe(false)
    }
    expect(USER_WS_DESKTOP_ROLE_EVENT).toBe("client.desktop_role")
    expect(isUserWsDesktopRoleFrame({ type: "client.desktop_role", role: "main_computer" })).toBe(true)
    expect(isUserWsDesktopRoleFrame({ type: "client.desktop_role", role: "secondary_desktop" })).toBe(true)
    for (const invalid of [
      null,
      [],
      { type: "client.desktop_role" },
      { type: "client.desktop_role", role: "admin" },
      { type: "client.desktop_role", role: "main_computer", extra: 1 },
      { type: "other", role: "main_computer" },
    ]) {
      expect(isUserWsDesktopRoleFrame(invalid)).toBe(false)
    }
  })
})
