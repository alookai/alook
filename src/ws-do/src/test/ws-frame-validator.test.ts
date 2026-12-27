import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
  COMMUNITY_FOCUS_SET_EVENT,
  WS_EVENTS,
} from "@alook/shared"
import {
  assertValidReadyTestFrame,
  assertValidWsTestFrame,
  sendRuntimeWsJson,
} from "./ws-frame-validator"
import {
  cleanupHarness,
  createConnectedMachineDO,
  makeReadyFrame,
  resetHarness,
  sendWsJson,
} from "../ws-durable/test-harness"

const VALID_E2EE_ENVELOPE = {
  epk: "A".repeat(43),
  iv: "B".repeat(16),
  tag: "C".repeat(22),
  ct: "YWJjMTIz",
}

const makeAccountPool = (poolId: "codex" | "claude", accountIds: string[] = ["acc_1"]) => ({
  poolId,
  activeAccountId: null,
  autoSwitchEnabled: false,
  switchThresholdPercent: 10,
  accounts: accountIds.map((id, order) => ({
    id,
    label: `Account ${id}`,
    isDefault: order === 0,
    order,
    status: "ready" as const,
  })),
})

describe("ws-do strict Zod test frame builders", () => {
  beforeEach(() => resetHarness())
  afterEach(() => cleanupHarness())

  it("rejects malformed ready frames including strict runtime & reasoning fields and allows opt-out", () => {
    expect(() => makeReadyFrame()).not.toThrow()
    expect(() => makeReadyFrame({ unknownKey: "drift" })).toThrow(/Unrecognized key.*allowInvalid: true/)
    expect(() => makeReadyFrame({ deviceFingerprint: "not-hex" })).toThrow(/deviceFingerprint.*allowInvalid: true/)
    expect(() => makeReadyFrame({
      runtimeReport: [{ id: "codex", unknownRuntimeField: true }],
    })).toThrow(/runtimeReport\.0.*Unrecognized key.*allowInvalid: true/)
    // Strict runtime enum/reasoning checks reject values that production .catch(...) absorbs.
    expect(() => makeReadyFrame({
      runtimeReport: [{ id: "codex", status: "degraded" }],
    })).toThrow(/runtimeReport\.0\.status.*allowInvalid: true/)
    expect(() => makeReadyFrame({
      runtimeReport: [{ id: "codex", installMethod: "bogus" }],
    })).toThrow(/runtimeReport\.0\.installMethod.*allowInvalid: true/)
    expect(() => makeReadyFrame({
      runtimeReport: [{ id: "codex", updateCapability: "bogus" }],
    })).toThrow(/runtimeReport\.0\.updateCapability.*allowInvalid: true/)
    expect(() => makeReadyFrame({
      runtimeReport: [{ id: "codex", reasoning: { updateMode: "unsupported", models: [], extra: 1 } }],
    })).toThrow(/runtimeReport\.0\.reasoning.*Unrecognized key.*allowInvalid: true/)
    expect(() => makeReadyFrame({
      runtimeReport: [{
        id: "codex",
        reasoning: {
          catalogOrigin: "bogus_origin",
          updateMode: "unsupported",
          models: [],
        },
      }],
    })).toThrow(/catalogOrigin.*allowInvalid: true/)
    expect(() => makeReadyFrame({
      runtimeReport: [{
        id: "codex",
        reasoning: {
          updateMode: "unsupported",
          models: [{
            id: "m1",
            supportedReasoningEfforts: [{ value: "high", extraEffortKey: true }],
          }],
        },
      }],
    })).toThrow(/Unrecognized key.*extraEffortKey.*allowInvalid: true/)

    expect(() => makeReadyFrame({ unknownKey: "drift" }, { allowInvalid: true })).not.toThrow()
    expect(() => makeReadyFrame({ deviceFingerprint: "not-hex" }, { allowInvalid: true })).not.toThrow()
    expect(() => assertValidReadyTestFrame({ type: "ready", runtimeReport: [] })).not.toThrow()
  })

  it("enforces prod refinements, nested strict objects, and daemon ack parity", async () => {
    const { durable, ws } = createConnectedMachineDO()

    expect(() => sendWsJson(durable, ws, {
      type: "agent:interrupt",
      agentId: "bot_1",
      requestId: "req-1",
      reason: "stop",
    })).toThrow(/Unrecognized keys.*allowInvalid: true/)

    expect(() => sendWsJson(durable, ws, {
      type: "agent_activity",
      agentId: "bot_1",
      state: "running",
      unknownField: 123,
    })).toThrow(/Unrecognized key.*allowInvalid: true/)

    expect(() => sendWsJson(durable, ws, {
      type: "runtime_models",
      runtimeId: "codex",
      requestId: "req_1",
      result: { status: "complete", runtimeReport: [{ id: "codex", status: "degraded" }] },
    })).toThrow(/runtimeReport\.0\.status.*allowInvalid: true/)

    // Preserves prod uniqueBy refinements AND strict nested objects on accounts_result.
    expect(() => assertValidWsTestFrame({
      type: "accounts_result",
      snapshot: { revision: 1, pools: [makeAccountPool("codex")] },
    })).not.toThrow()
    expect(() => sendWsJson(durable, ws, {
      type: "accounts_result",
      snapshot: { revision: 1, pools: [makeAccountPool("codex"), makeAccountPool("codex")] },
    })).toThrow(/duplicate poolId.*allowInvalid: true/)
    expect(() => sendWsJson(durable, ws, {
      type: "accounts_result",
      snapshot: { revision: 1, pools: [makeAccountPool("codex", ["acc_1", "acc_1"])] },
    })).toThrow(/duplicate account id.*allowInvalid: true/)
    expect(() => sendWsJson(durable, ws, {
      type: "accounts_result",
      snapshot: {
        revision: 1,
        pools: [{ ...makeAccountPool("codex"), extraPoolKey: true }],
      },
    })).toThrow(/Unrecognized key.*extraPoolKey.*allowInvalid: true/)

    // Valid E2EE envelope passes; extra key on valid envelope is rejected by strict nested schema.
    expect(() => assertValidWsTestFrame({
      type: "machine:tunnel_res",
      requestId: "req_1234",
      status: 200,
      envelope: VALID_E2EE_ENVELOPE,
    })).not.toThrow()
    expect(() => sendWsJson(durable, ws, {
      type: "machine:tunnel_res",
      requestId: "req_1234",
      status: 200,
      envelope: { ...VALID_E2EE_ENVELOPE, extra: 1 },
    })).toThrow(/Unrecognized key.*extra.*allowInvalid: true/)

    // Strict nested bot_audit_event (event + payload) + idle_timeout superRefine preserved.
    expect(() => assertValidWsTestFrame({
      type: "bot_audit_event",
      agentId: "bot_1",
      event: { kind: "model_changed", payload: { from: null, to: "opus" } },
    })).not.toThrow()
    expect(() => sendWsJson(durable, ws, {
      type: "bot_audit_event",
      agentId: "bot_1",
      event: { kind: "model_changed", payload: { from: null, to: "opus" }, extraEventKey: 1 },
    })).toThrow(/Unrecognized key.*extraEventKey.*allowInvalid: true/)
    expect(() => sendWsJson(durable, ws, {
      type: "bot_audit_event",
      agentId: "bot_1",
      event: { kind: "model_changed", payload: { from: null, to: "opus", extraPayloadKey: 1 } },
    })).toThrow(/Unrecognized key.*extraPayloadKey.*allowInvalid: true/)
    expect(() => sendWsJson(durable, ws, {
      type: "bot_audit_event",
      agentId: "bot_1",
      event: { kind: "session_reset", payload: { trigger: "idle_timeout" } },
    })).toThrow(/eventId is required.*allowInvalid: true/)

    // Daemon OutboundFrame parity: agent_wake_ack requires launchId & structured error { code, message }.
    expect(() => sendWsJson(durable, ws, {
      type: "agent_wake_ack",
      agentId: "bot_1",
      status: "ok",
    })).toThrow(/launchId.*allowInvalid: true/)
    expect(() => sendWsJson(durable, ws, {
      type: "agent_wake_ack",
      agentId: "bot_1",
      launchId: "l_1",
      status: "error",
      error: "bare_string_error",
    })).toThrow(/error.*allowInvalid: true/)
    expect(() => sendWsJson(durable, ws, {
      type: "agent_wake_ack",
      agentId: "bot_1",
      launchId: "l_1",
      status: "error",
      error: { code: "spawn_failed" },
    })).toThrow(/message.*allowInvalid: true/)
    expect(() => assertValidWsTestFrame({
      type: "agent_stopped_ack",
      agentId: "bot_1",
      status: "ok",
    })).not.toThrow()

    expect(() => sendWsJson(durable, ws, {
      type: COMMUNITY_FOCUS_SET_EVENT,
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      serverId: 42,
    })).toThrow(/serverId.*allowInvalid: true/)

    expect(() => sendWsJson(durable, ws, { type: "unknown_frame_type" }))
      .toThrow(/unknown WS frame type.*allowInvalid: true/)
    expect(() => sendWsJson(durable, ws, { type: "toString" }))
      .toThrow(/unknown WS frame type "toString".*allowInvalid: true/)
    expect(() => sendWsJson(durable, ws, { type: "__proto__" }))
      .toThrow(/unknown WS frame type "__proto__".*allowInvalid: true/)
    expect(() => sendWsJson(durable, ws, { type: "" }))
      .toThrow(/frame\.type must be a non-empty string.*allowInvalid: true/)
    expect(() => sendWsJson(durable, ws, null)).toThrow(/plain JSON object.*allowInvalid: true/)
    expect(() => sendWsJson(durable, ws, [])).toThrow(/plain JSON object.*allowInvalid: true/)

    await expect(sendWsJson(durable, ws, {
      type: "agent:interrupt",
      agentId: "bot_1",
    })).resolves.toBeUndefined()

    await expect(sendWsJson(durable, ws, {
      type: "agent:interrupt",
      agentId: "bot_1",
      requestId: "req-1",
    }, { allowInvalid: true })).resolves.toBeUndefined()
  })

  it("enforces strict validation in sendRuntimeWsJson with allowInvalid: true opt-out", () => {
    const send = vi.fn()
    const ws = { send }

    expect(() => sendRuntimeWsJson(ws, {
      type: WS_EVENTS.TYPING_START,
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      channelId: "ch_1",
      spoofed: true,
    })).toThrow(/Unrecognized key.*spoofed.*allowInvalid: true/)
    expect(send).not.toHaveBeenCalled()

    sendRuntimeWsJson(ws, {
      type: WS_EVENTS.TYPING_START,
      schemaVersion: BUSINESS_SCHEMA_VERSION,
      channelId: "ch_1",
    })
    expect(send).toHaveBeenCalledTimes(1)

    sendRuntimeWsJson(
      ws,
      { type: "agent_typing", agentId: "bot_1", channelId: "ch_1" },
      { allowInvalid: true },
    )
    expect(send).toHaveBeenCalledTimes(2)
    expect(() => assertValidWsTestFrame({
      type: "auth",
      token: "tok_1",
      communityContract: BUSINESS_SCHEMA_VERSION,
    })).not.toThrow()
    expect(() => assertValidWsTestFrame({
      type: COMMUNITY_BOT_RUNTIME_RESYNC_EVENT,
      schemaVersion: BUSINESS_SCHEMA_VERSION,
    })).not.toThrow()
  })
})
