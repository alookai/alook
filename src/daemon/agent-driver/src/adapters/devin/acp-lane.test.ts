import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectLaneEvents as eventsFrom,
  createFakeAcpProcess,
  failJsonRpc,
  respondJsonRpc as respond,
  sendJsonRpc as send,
  type FakeAcpProcess as FakeProcess,
  type RpcMessage,
} from "../../testing/acp-harness.js";
import { fakeLaunchContext } from "../../testing/adapter-fixture.js";
import { DevinAcpLane } from "./acp-lane.js";
import { classifyDevinRateLimitError } from "./rate-limit.js";

const killProcessTree = vi.hoisted(() => vi.fn(async () => {}));

vi.mock("../../internal/kill-tree.js", async () => {
  const actual = await vi.importActual<typeof import("../../internal/kill-tree.js")>("../../internal/kill-tree.js");
  return { ...actual, killProcessTree };
});

function buildConfigOptions(state: {
  mode: string;
  model: string;
  thought?: string;
  omitBypass?: boolean;
  omitAsk?: boolean;
}) {
  const modes = [
    ...(state.omitAsk ? [] : [{ value: "ask", name: "Ask" }]),
    { value: "accept-edits", name: "Accept Edits" },
    { value: "smart", name: "Smart" },
    ...(state.omitBypass ? [] : [{ value: "bypass", name: "Bypass" }]),
  ];
  return [
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: state.mode,
      options: modes,
    },
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: state.model,
      options: [
        { value: "swe-2-1-medium", name: "SWE-2.1" },
        { value: "claude-opus-5-5-medium", name: "Claude Opus 5.5" },
        { value: "kimi-k2-6", name: "Kimi K2.6" },
      ],
    },
    ...(state.model === "kimi-k2-6" ? [] : [{
      id: "thought_level",
      name: "Thought level",
      category: "thought_level",
      type: "select",
      currentValue: state.thought ?? "medium",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "XHigh" },
        { value: "max", name: "Max" },
      ],
    }]),
  ];
}

function context(overrides: Record<string, unknown> = {}) {
  return fakeLaunchContext("devin", "/tmp/devin-acp-test", {
    config: { runtimeConfig: { model: { kind: "default" } } },
    ...overrides,
  });
}

function installServer(options: {
  sessionId?: string;
  initialMode?: string;
  initialModel?: string;
  initialThought?: string;
  omitBypass?: boolean;
  omitAsk?: boolean;
  emptyModels?: boolean;
  legacyModels?: Record<string, unknown>;
  canClose?: boolean | "boolean";
  loadError?: { message: string; code?: number };
  newError?: { message: string; code?: number };
  setConfigError?: string | ((configId: string) => string | undefined);
  setConfigResponse?: "empty" | "omit";
  wrongConfirmValue?: string;
  preReadyConfigUpdate?: boolean;
} = {}) {
  const messages: RpcMessage[] = [];
  const prompts: RpcMessage[] = [];
  const state = {
    mode: options.initialMode ?? "ask",
    model: options.initialModel ?? "swe-2-1-medium",
    thought: options.initialThought ?? "medium",
    omitBypass: options.omitBypass,
    omitAsk: options.omitAsk,
  };
  const sessionId = options.sessionId ?? "devin-session-1";
  const proc = createFakeAcpProcess({
    kill: vi.fn(() => true),
    onMessage: (p: FakeProcess, msg: RpcMessage) => {
      messages.push(msg);
      switch (msg.method) {
        case "initialize":
          respond(p, msg, {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              ...(options.canClose === "boolean"
                ? { sessionCapabilities: { close: true } }
                : options.canClose
                  ? { sessionCapabilities: { close: {} } }
                  : {}),
            },
          });
          break;
        case "session/new":
          if (options.newError) {
            failJsonRpc(p, msg, options.newError.message, { code: options.newError.code ?? -32000 });
            break;
          }
          respond(p, msg, {
            sessionId,
            configOptions: options.emptyModels ? [] : buildConfigOptions(state),
            ...(options.legacyModels ? { models: options.legacyModels } : {}),
          });
          break;
        case "session/load":
          if (options.loadError) {
            failJsonRpc(p, msg, options.loadError.message, { code: options.loadError.code ?? -32000 });
            break;
          }
          if (options.preReadyConfigUpdate) {
            state.thought = "xhigh";
            send(p, {
              method: "session/update",
              params: {
                sessionId,
                update: {
                  sessionUpdate: "config_option_update",
                  configOptions: buildConfigOptions(state),
                },
              },
            });
            respond(p, msg, { sessionId });
            break;
          }
          respond(p, msg, {
            sessionId,
            configOptions: options.emptyModels ? [] : buildConfigOptions(state),
            ...(options.legacyModels ? { models: options.legacyModels } : {}),
          });
          break;
        case "session/set_config_option": {
          const params = msg.params as { configId?: string; value?: string };
          const err = typeof options.setConfigError === "function"
            ? options.setConfigError(params.configId ?? "")
            : options.setConfigError;
          if (err) {
            failJsonRpc(p, msg, err);
            break;
          }
          const applied = options.wrongConfirmValue ?? params.value ?? "";
          if (params.configId === "mode") state.mode = applied;
          if (params.configId === "model") state.model = applied;
          if (params.configId === "thought_level") state.thought = applied;
          if (options.setConfigResponse === "empty") {
            respond(p, msg, { configOptions: [] });
          } else if (options.setConfigResponse === "omit") {
            respond(p, msg, {});
          } else {
            respond(p, msg, { configOptions: buildConfigOptions(state) });
          }
          break;
        }
        case "session/prompt":
          prompts.push(msg);
          break;
        case "session/close":
          respond(p, msg, {});
          break;
      }
    },
  });
  return { process: proc, messages, prompts, sessionId, state };
}

beforeEach(() => {
  killProcessTree.mockClear();
});

describe("classifyDevinRateLimitError", () => {
  const now = Date.UTC(2026, 11, 22, 10, 0, 0);

  it("classifies free model rate limits, daily/weekly quota exhaustion, and parses relative + compound + UTC reset times", () => {
    expect(classifyDevinRateLimitError("Reached free model rate limit. Try again in 1 hour 30 minutes.", now)).toEqual({
      code: "devin.rate_limited",
      resetsAt: "2026-12-22T11:30:00.000Z",
    });

    expect(classifyDevinRateLimitError("Reached free model rate limit. Try again in 1 hour and 30 minutes.", now)).toEqual({
      code: "devin.rate_limited",
      resetsAt: "2026-12-22T11:30:00.000Z",
    });

    expect(classifyDevinRateLimitError("Reached free model rate limit. Try again in 1h, 30m.", now)).toEqual({
      code: "devin.rate_limited",
      resetsAt: "2026-12-22T11:30:00.000Z",
    });

    expect(classifyDevinRateLimitError("Reached free model rate limit in free tier. Try again in 10 minutes.", now)).toEqual({
      code: "devin.rate_limited",
      resetsAt: "2026-12-22T10:10:00.000Z",
    });

    expect(classifyDevinRateLimitError("Reached free model rate limit after recent runs. Wait 2 hours.", now)).toEqual({
      code: "devin.rate_limited",
      resetsAt: "2026-12-22T12:00:00.000Z",
    });

    expect(classifyDevinRateLimitError("Reached free model rate limit. Try again in 1 day, 2 hours, and 30 minutes.", now)).toEqual({
      code: "devin.rate_limited",
      resetsAt: "2026-12-23T12:30:00.000Z",
    });

    expect(classifyDevinRateLimitError("Your daily usage quota has been exhausted. Resets at 14:15 UTC.", now)).toEqual({
      code: "devin.quota_exhausted",
      resetsAt: "2026-12-22T14:16:00.000Z",
    });

    expect(classifyDevinRateLimitError("Your weekly usage quota has been exhausted. Resets at 08:00 UTC.", now)).toEqual({
      code: "devin.quota_exhausted",
      resetsAt: "2026-12-23T08:01:00.000Z",
    });

    expect(classifyDevinRateLimitError("Your weekly usage quota has been exhausted. Visit https://app.devin.ai/settings/usage.", now)).toEqual({
      code: "devin.quota_exhausted",
    });

    expect(classifyDevinRateLimitError("Reached free model rate limit. Wait 45 seconds.", now)).toEqual({
      code: "devin.rate_limited",
      resetsAt: "2026-12-22T10:00:45.000Z",
    });

    expect(classifyDevinRateLimitError("Reached free model rate limit. Wait 9999999999999999 seconds.", now)).toEqual({
      code: "devin.rate_limited",
    });

    const start = performance.now();
    expect(classifyDevinRateLimitError(`Reached free model rate limit in ${" ".repeat(500)}!`, now)).toEqual({
      code: "devin.rate_limited",
    });
    expect(performance.now() - start).toBeLessThan(50);

    expect(classifyDevinRateLimitError("Unrelated network error", now)).toBeNull();
  });
});

describe("DevinAcpLane lifecycle, permissions, settings, and updates", () => {
  it("sets bypass mode for autonomous bots, configures model + thought_level, streams deduplicated updates, and closes cleanly", async () => {
    const server = installServer({ canClose: "boolean" });
    const ctx = context({
      config: {
        runtimeConfig: {
          model: { kind: "named", name: "claude-opus-5-5-medium" },
          reasoningEffort: "high",
        },
      },
    });
    const lane = new DevinAcpLane({ spawn: async () => ({ process: server.process }) }, ctx);
    const events = eventsFrom(lane);

    const started = await lane.start({ text: "hello" });
    expect(started).toMatchObject({ ok: true, acceptedAs: "prompt" });
    expect(server.state).toMatchObject({
      mode: "bypass",
      model: "claude-opus-5-5-medium",
      thought: "high",
    });

    expect(await lane.send({ text: "busy", mode: "busy" })).toMatchObject({ ok: false, reason: "runtime_busy" });

    send(server.process, {
      method: "session/update",
      params: { sessionId: server.sessionId, _meta: { isReplay: true }, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ignored" } } },
    });
    send(server.process, {
      method: "session/update",
      params: { sessionId: server.sessionId, update: { sessionUpdate: "available_commands_update", availableCommands: [] } },
    });
    send(server.process, {
      method: "session/update",
      params: { sessionId: server.sessionId, update: { sessionUpdate: "current_mode_update", modeId: "bypass" } },
    });
    send(server.process, {
      method: "session/update",
      params: { sessionId: server.sessionId, update: { sessionUpdate: "usage_update", used: 100, size: 200000 } },
    });
    send(server.process, {
      method: "session/update",
      params: { sessionId: server.sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } } },
    });
    send(server.process, {
      method: "session/update",
      params: { sessionId: server.sessionId, update: { sessionUpdate: "plan", entries: [] } },
    });
    send(server.process, {
      method: "session/update",
      params: { sessionId: server.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", rawInput: { path: "a.ts" } } },
    });
    send(server.process, {
      method: "session/update",
      params: { sessionId: server.sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "ok" } },
    });
    send(server.process, {
      method: "session/update",
      params: { sessionId: server.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t2", title: "Fast", status: "failed", rawOutput: "err" } },
    });
    // Duplicate terminal tool_call replay for t2 must be deduplicated
    send(server.process, {
      method: "session/update",
      params: { sessionId: server.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t2", title: "Fast", status: "failed", rawOutput: "err" } },
    });
    send(server.process, {
      method: "session/update",
      params: { sessionId: server.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t3", title: "Unclosed" } },
    });
    send(server.process, {
      method: "session/update",
      params: { sessionId: server.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } },
    });

    respond(server.process, server.prompts[0]!, { stopReason: "end_turn" });

    expect(events).toContainEqual({
      kind: "telemetry",
      name: "context_usage",
      source: "devin.acp",
      used: 100,
      limit: 200_000,
    });
    expect(events).toContainEqual({ kind: "assistant_reasoning_delta", text: "thinking" });
    expect(events).toContainEqual({ kind: "internal_progress", source: "devin.acp", itemType: "plan" });
    expect(events).toContainEqual({ kind: "tool_call", callId: "t1", name: "Read", input: { path: "a.ts" } });
    expect(events).toContainEqual({ kind: "tool_output", callId: "t1", name: "Read", outcome: "success", output: "ok" });
    expect(events.filter((e) => e.kind === "tool_call" && e.callId === "t2")).toHaveLength(1);
    expect(events.filter((e) => e.kind === "tool_output" && e.callId === "t2")).toHaveLength(1);
    expect(events).toContainEqual({ kind: "tool_output", callId: "t3", name: "Unclosed", outcome: "unknown" });
    expect(events).toContainEqual({ kind: "assistant_message_delta", text: "done" });
    expect(events).toContainEqual(expect.objectContaining({ kind: "turn_end", outcome: "success", stopReason: "end_turn" }));

    expect(await lane.updateSettings({ reasoningEffort: "xhigh" })).toEqual({ status: "acknowledged", effective: "next_turn" });
    expect(server.state.thought).toBe("xhigh");
    expect(await lane.updateSettings({ reasoningEffort: null })).toEqual({ status: "unsupported" });
    expect(await lane.updateSettings({ reasoningEffort: "nonexistent" })).toMatchObject({
      status: "failed",
      error: { code: "unsupported_reasoning_effort" },
    });

    send(server.process, {
      method: "session/update",
      params: { sessionId: server.sessionId, update: { sessionUpdate: "config_option_update", configOptions: buildConfigOptions({ mode: "bypass", model: "swe-2-1-medium", thought: "low" }) } },
    });
    expect(events).toContainEqual({
      kind: "configuration_observed",
      observation: { evidence: "observed", effective: "current", model: "swe-2-1-medium", reasoningEffort: "low" },
    });

    const next = await lane.send({ text: "second", mode: "idle" });
    expect(next).toMatchObject({ ok: true, acceptedAs: "prompt" });
    expect(await lane.updateSettings({ reasoningEffort: "high" })).toMatchObject({
      status: "failed",
      error: { code: "settings_runtime_busy" },
    });
    expect(await lane.interrupt({ reason: "user" })).toBe(true);
    expect(server.messages).toContainEqual({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: server.sessionId } });
    respond(server.process, server.prompts[1]!, { stopReason: "cancelled" });
    expect(events).toContainEqual(expect.objectContaining({ kind: "turn_end", outcome: "interrupted", stopReason: "cancelled" }));

    await lane.stop({ reason: "done", forceAfterMs: 100 });
    expect(server.messages).toContainEqual(expect.objectContaining({ method: "session/close", params: { sessionId: server.sessionId } }));
    expect(await lane.send({ text: "after", mode: "idle" })).toEqual({ ok: false, reason: "closed" });
    expect(await lane.updateSettings({ reasoningEffort: "low" })).toMatchObject({
      status: "failed",
      error: { code: "settings_session_unavailable" },
    });
  });

  it("enforces interactive ask mode when interactivePermissions is true and fails closed if bypass cannot be downgraded", async () => {
    const askServer = installServer({ initialMode: "ask" });
    const askLane = new DevinAcpLane(
      { spawn: async () => ({ process: askServer.process }) },
      context({ interactivePermissions: true }),
    );
    const askEvents = eventsFrom(askLane);
    await expect(askLane.start({ text: "run tests" })).resolves.toMatchObject({ ok: true });
    expect(askServer.state.mode).toBe("ask");
    expect(askServer.messages.some((m) => m.method === "session/set_config_option" && (m.params as { configId?: string })?.configId === "mode")).toBe(false);

    send(askServer.process, {
      id: 99,
      method: "session/request_permission",
      params: {
        sessionId: askServer.sessionId,
        toolCall: { title: "Bash", rawInput: { command: "pnpm test" } },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    const req = askEvents.find((e) => e.kind === "input_requested");
    expect(req).toBeDefined();
    expect(await askLane.respondToInput({ requestId: (req as { request: { requestId: string } }).request.requestId, approved: true })).toBe(true);
    expect(askServer.messages).toContainEqual({ jsonrpc: "2.0", id: 99, result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
    await askLane.stop({ forceAfterMs: 0 });

    const downgradeServer = installServer({ initialMode: "bypass" });
    const downgradeLane = new DevinAcpLane(
      { spawn: async () => ({ process: downgradeServer.process }) },
      context({ interactivePermissions: true }),
    );
    await expect(downgradeLane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
    expect(downgradeServer.state.mode).toBe("ask");
    await downgradeLane.stop({ forceAfterMs: 0 });

    const stuckBypassServer = installServer({ initialMode: "bypass", omitAsk: true });
    const stuckBypassLane = new DevinAcpLane(
      { spawn: async () => ({ process: stuckBypassServer.process }) },
      context({ interactivePermissions: true }),
    );
    await expect(stuckBypassLane.start({ text: "hi" })).resolves.toMatchObject({ ok: false, reason: "incompatible_configuration" });

    const rejectedAskServer = installServer({ initialMode: "bypass", setConfigError: "policy locked" });
    const rejectedAskLane = new DevinAcpLane(
      { spawn: async () => ({ process: rejectedAskServer.process }) },
      context({ interactivePermissions: true }),
    );
    await expect(rejectedAskLane.start({ text: "hi" })).resolves.toMatchObject({ ok: false, reason: "incompatible_configuration" });
  });

  it("falls back to allow_once when bypass is not offered or rejected by org policy", async () => {
    const omittedServer = installServer({ initialMode: "ask", omitBypass: true });
    const omittedLane = new DevinAcpLane({ spawn: async () => ({ process: omittedServer.process }) }, context());
    await expect(omittedLane.start({ text: "edit" })).resolves.toMatchObject({ ok: true });
    expect(omittedServer.state.mode).toBe("ask");
    send(omittedServer.process, {
      id: 77,
      method: "session/request_permission",
      params: {
        sessionId: omittedServer.sessionId,
        options: [{ optionId: "opt-allow", name: "Allow", kind: "allow_once" }],
      },
    });
    expect(omittedServer.messages).toContainEqual({ jsonrpc: "2.0", id: 77, result: { outcome: { outcome: "selected", optionId: "opt-allow" } } });
    await omittedLane.stop({ forceAfterMs: 0 });

    const rejectedBypassServer = installServer({
      initialMode: "ask",
      setConfigError: (configId) => (configId === "mode" ? "org policy forbids bypass" : undefined),
    });
    const rejectedBypassLane = new DevinAcpLane({ spawn: async () => ({ process: rejectedBypassServer.process }) }, context());
    const rejectedBypassEvents = eventsFrom(rejectedBypassLane);
    await expect(rejectedBypassLane.start({ text: "edit" })).resolves.toMatchObject({ ok: true });
    expect(rejectedBypassEvents).toContainEqual(expect.objectContaining({
      kind: "runtime_diagnostic",
      severity: "warning",
      message: expect.stringContaining("falling back"),
    }));
    await rejectedBypassLane.stop({ forceAfterMs: 0 });
  });

  it("classifies quota exhaustion and rate limit prompt failures cleanly without dynamic resetsAt suffix", async () => {
    const server = installServer();
    const lane = new DevinAcpLane({ spawn: async () => ({ process: server.process }) }, context());
    const events = eventsFrom(lane);

    await lane.start({ text: "first" });
    failJsonRpc(server.process, server.prompts[0]!, "Your weekly usage quota has been exhausted. Resets at 14:15 UTC.");
    const quotaEvent = events.find((e) => e.kind === "error" && e.code === "devin.quota_exhausted");
    expect(quotaEvent).toBeDefined();
    expect((quotaEvent as { message: string }).message).not.toContain("resetsAt=");

    await lane.send({ text: "second", mode: "idle" });
    failJsonRpc(server.process, server.prompts[1]!, "Reached free model rate limit. Try again in 10 minutes.");
    const rateEvent = events.find((e) => e.kind === "error" && e.code === "devin.rate_limited");
    expect(rateEvent).toBeDefined();
    expect((rateEvent as { message: string }).message).not.toContain("resetsAt=");

    await lane.stop({ forceAfterMs: 0 });
  });

  it("handles setConfigOption edge cases, RPC rejection, pre-ready config updates, and async stdin EPIPE safely", async () => {
    const emptyConfirmServer = installServer({ initialMode: "bypass", setConfigResponse: "empty" });
    const emptyConfirmLane = new DevinAcpLane(
      { spawn: async () => ({ process: emptyConfirmServer.process }) },
      context({ config: { runtimeConfig: { model: { kind: "named", name: "claude-opus-5-5-medium" } } } }),
    );
    await expect(emptyConfirmLane.start({ text: "hi" })).resolves.toMatchObject({ ok: false, reason: "incompatible_configuration" });

    const omitConfirmServer = installServer({ initialMode: "bypass", setConfigResponse: "omit" });
    const omitConfirmLane = new DevinAcpLane(
      { spawn: async () => ({ process: omitConfirmServer.process }) },
      context({ config: { runtimeConfig: { model: { kind: "named", name: "claude-opus-5-5-medium" }, reasoningEffort: "high" } } }),
    );
    const omitConfirmEvents = eventsFrom(omitConfirmLane);
    await expect(omitConfirmLane.start({ text: "hi" })).resolves.toMatchObject({ ok: true });
    expect(omitConfirmEvents).toContainEqual({
      kind: "configuration_observed",
      observation: { evidence: "observed", effective: "current", model: "claude-opus-5-5-medium", reasoningEffort: "high" },
    });
    await omitConfirmLane.stop({ forceAfterMs: 0 });

    const rpcRejectServer = installServer({
      initialMode: "bypass",
      setConfigError: (configId) => (configId === "model" ? "model disabled" : undefined),
    });
    const rpcRejectLane = new DevinAcpLane(
      { spawn: async () => ({ process: rpcRejectServer.process }) },
      context({ config: { runtimeConfig: { model: { kind: "named", name: "claude-opus-5-5-medium" } } } }),
    );
    await expect(rpcRejectLane.start({ text: "hi" })).resolves.toMatchObject({ ok: false, reason: "incompatible_configuration" });

    const preReadyServer = installServer({ initialMode: "bypass", preReadyConfigUpdate: true });
    const preReadyLane = new DevinAcpLane({ spawn: async () => ({ process: preReadyServer.process }) }, context());
    const preReadyEvents = eventsFrom(preReadyLane);
    await expect(preReadyLane.start({ text: "hi", sessionId: preReadyServer.sessionId })).resolves.toMatchObject({ ok: true });
    expect(preReadyEvents).toContainEqual({
      kind: "configuration_observed",
      observation: { evidence: "observed", effective: "current", model: "swe-2-1-medium", reasoningEffort: "xhigh" },
    });

    // Async stdin EPIPE during active session must not throw uncaught EventEmitter error
    const epipe = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    expect(() => preReadyServer.process.stdin.emit("error", epipe)).not.toThrow();
    await preReadyLane.stop({ forceAfterMs: 0 });
  });

  it("handles auth failure, missing resume session, empty catalog, invalid model/effort, confirmation mismatch, and diagnostics", async () => {
    const authServer = installServer({ newError: { message: "Authentication required", code: -32000 } });
    const authLane = new DevinAcpLane({ spawn: async () => ({ process: authServer.process }) }, context());
    await expect(authLane.start({ text: "hi" })).resolves.toMatchObject({ ok: false, reason: "authentication" });

    const missingServer = installServer({ loadError: { message: "Session not found", code: -32602 } });
    const missingLane = new DevinAcpLane({ spawn: async () => ({ process: missingServer.process }) }, context());
    await expect(missingLane.start({ text: "hi", sessionId: "missing-id" })).resolves.toMatchObject({ ok: false, reason: "reset_required" });

    const emptyServer = installServer({ emptyModels: true });
    const emptyLane = new DevinAcpLane(
      { spawn: async () => ({ process: emptyServer.process }) },
      context({ config: { runtimeConfig: { model: { kind: "named", name: "swe-2-1-medium" } } } }),
    );
    await expect(emptyLane.start({ text: "hi" })).resolves.toMatchObject({ ok: false, reason: "transient_start_failure" });

    const badModelServer = installServer();
    const badModelLane = new DevinAcpLane(
      { spawn: async () => ({ process: badModelServer.process }) },
      context({ config: { runtimeConfig: { model: { kind: "named", name: "nonexistent-model" } } } }),
    );
    await expect(badModelLane.start({ text: "hi" })).resolves.toMatchObject({ ok: false, reason: "incompatible_configuration" });

    const nonThinkingServer = installServer();
    const nonThinkingLane = new DevinAcpLane(
      { spawn: async () => ({ process: nonThinkingServer.process }) },
      context({ config: { runtimeConfig: { model: { kind: "named", name: "kimi-k2-6" }, reasoningEffort: "high" } } }),
    );
    await expect(nonThinkingLane.start({ text: "hi" })).resolves.toMatchObject({ ok: false, reason: "incompatible_configuration" });

    const mismatchServer = installServer({ wrongConfirmValue: "other-model" });
    const mismatchLane = new DevinAcpLane(
      { spawn: async () => ({ process: mismatchServer.process }) },
      context({ config: { runtimeConfig: { model: { kind: "named", name: "claude-opus-5-5-medium" } } } }),
    );
    await expect(mismatchLane.start({ text: "hi" })).resolves.toMatchObject({ ok: false, reason: "incompatible_configuration" });

    const diagServer = installServer({ initialMode: "bypass", setConfigError: "rejected" });
    const diagLane = new DevinAcpLane({ spawn: async () => ({ process: diagServer.process }) }, context());
    const diagEvents = eventsFrom(diagLane);
    await diagLane.start({ text: "hi" });
    send(diagServer.process, { method: "unknown/method", params: {} });
    send(diagServer.process, { method: "session/update", params: { sessionId: "other-session", update: { sessionUpdate: "agent_message_chunk" } } });
    send(diagServer.process, { method: "session/update", params: { sessionId: diagServer.sessionId, update: { sessionUpdate: "tool_call", toolCallId: 123 } } });
    send(diagServer.process, { method: "session/update", params: { sessionId: diagServer.sessionId, update: { sessionUpdate: "mystery_event" } } });
    respond(diagServer.process, diagServer.prompts[0]!, { stopReason: "end_turn" });
    send(diagServer.process, { method: "session/update", params: { sessionId: diagServer.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "stray" } } } });
    expect(await diagLane.updateSettings({ reasoningEffort: "high" })).toMatchObject({ status: "failed", error: { code: "settings_update_failed" } });
    expect(diagEvents.filter((e) => e.kind === "runtime_diagnostic").length).toBeGreaterThanOrEqual(5);
    await diagLane.stop({ forceAfterMs: 0 });
  });

  it("handles legacy model observation fallback, unexpected exit cleanup, and stdin write rollback", async () => {
    const legacyServer = installServer({
      emptyModels: true,
      legacyModels: { currentModelId: "swe-1-6-fast", availableModels: [{ modelId: "swe-1-6-fast" }] },
    });
    const legacyLane = new DevinAcpLane({ spawn: async () => ({ process: legacyServer.process }) }, context());
    const legacyEvents = eventsFrom(legacyLane);
    await expect(legacyLane.start({ text: "hello" })).resolves.toMatchObject({ ok: true });
    expect(legacyEvents).toContainEqual(expect.objectContaining({
      kind: "model_observed",
      observation: expect.objectContaining({ model: "swe-1-6-fast" }),
    }));
    send(legacyServer.process, {
      method: "session/update",
      params: { sessionId: legacyServer.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "t-exit", title: "Shell" } },
    });
    legacyServer.process.emit("exit", 1, null);
    expect(legacyEvents).toContainEqual({ kind: "tool_output", callId: "t-exit", name: "Shell", outcome: "unknown" });

    const brokenServer = installServer({ initialMode: "bypass" });
    const brokenLane = new DevinAcpLane({ spawn: async () => ({ process: brokenServer.process }) }, context());
    await brokenLane.start({ text: "first" });
    respond(brokenServer.process, brokenServer.prompts[0]!, { stopReason: "end_turn" });
    brokenServer.process.stdin.write = (() => { throw new Error("broken pipe"); }) as typeof brokenServer.process.stdin.write;
    await expect(brokenLane.send({ text: "second", mode: "idle" })).rejects.toThrow("broken pipe");
    await brokenLane.stop({ forceAfterMs: 0 });
  });
});
