import { afterEach, describe, expect, it, vi } from "vitest";
import { flattenAcpSelectOptions, RUNTIME_MODEL_CATALOG_MAX } from "../../internal/model-catalog.js";
import {
  createFakeAcpProcess,
  failJsonRpc,
  respondJsonRpc as respond,
  type FakeAcpProcess as FakeProcess,
} from "../../testing/acp-harness.js";
import {
  isDevinAuthErrorPayload,
  parseDevinAcpModelCatalog,
  probeDevinAcpCatalog,
} from "./catalog-probe.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function fakeProcess(onMessage: (process: FakeProcess, message: Record<string, unknown>) => void): FakeProcess {
  return createFakeAcpProcess({ onMessage, pid: 4242, kill: vi.fn(() => true) });
}

function thoughtOptionFor(modelId: string) {
  if (modelId === "kimi-k2-6") return [];
  if (modelId === "claude-opus-5-5-medium") {
    return [{
      id: "thought_level",
      name: "Thought level",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    }];
  }
  return [{
    id: "thought_level",
    name: "Thought level",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "max", name: "Max" },
      { value: "low", name: "Low" },
      { value: "custom_tier", name: "Custom" },
      { value: "high", name: "High" },
      { value: "medium", name: "Medium" },
      { value: "xhigh", name: "XHigh" },
    ],
  }];
}

function makeDevinConfigOptions(activeModel = "swe-2-1-medium", includeThought = true) {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: activeModel,
      options: [
        {
          label: "Cognition",
          options: [{ value: "swe-2-1-medium", name: "SWE-2.1" }],
        },
        { value: "claude-opus-5-5-medium", name: "Claude Opus 5.5" },
        { value: "kimi-k2-6", name: "Kimi K2.6" },
      ],
    },
    ...(includeThought ? thoughtOptionFor(activeModel) : []),
  ];
}

function makeDevinSession(activeModel = "swe-2-1-medium", includeThought = true) {
  return {
    sessionId: "devin-list-1",
    configOptions: makeDevinConfigOptions(activeModel, includeThought),
  };
}

describe("Devin ACP model catalog parsing", () => {
  it("parses grouped configOptions models and attaches sorted thought_level to active model", () => {
    expect(parseDevinAcpModelCatalog(makeDevinSession())).toEqual({
      updateMode: "live_next_turn",
      defaultModelId: "swe-2-1-medium",
      models: [
        {
          id: "swe-2-1-medium",
          displayName: "SWE-2.1",
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: [
            { value: "low", description: "Low" },
            { value: "medium", description: "Medium" },
            { value: "high", description: "High" },
            { value: "xhigh", description: "XHigh" },
            { value: "max", description: "Max" },
            { value: "custom_tier", description: "Custom" },
          ],
        },
        { id: "claude-opus-5-5-medium", displayName: "Claude Opus 5.5", supportedReasoningEfforts: [] },
        { id: "kimi-k2-6", displayName: "Kimi K2.6", supportedReasoningEfforts: [] },
      ],
    });
  });

  it("handles non-thinking models, legacy models fallback, empty payloads, and truncation", () => {
    expect(parseDevinAcpModelCatalog(null)).toBeUndefined();
    expect(parseDevinAcpModelCatalog({})).toBeUndefined();
    expect(parseDevinAcpModelCatalog(makeDevinSession("kimi-k2-6", false))).toEqual({
      updateMode: "unsupported",
      defaultModelId: "kimi-k2-6",
      models: [
        { id: "swe-2-1-medium", displayName: "SWE-2.1", supportedReasoningEfforts: [] },
        { id: "claude-opus-5-5-medium", displayName: "Claude Opus 5.5", supportedReasoningEfforts: [] },
        { id: "kimi-k2-6", displayName: "Kimi K2.6", supportedReasoningEfforts: [] },
      ],
    });
    expect(parseDevinAcpModelCatalog({
      models: {
        currentModelId: "swe-1-6-fast",
        availableModels: [{ modelId: "swe-1-6-fast", name: "SWE 1.6 Fast" }],
      },
    })).toEqual({
      updateMode: "unsupported",
      defaultModelId: "swe-1-6-fast",
      models: [{ id: "swe-1-6-fast", displayName: "SWE 1.6 Fast", supportedReasoningEfforts: [] }],
    });

    const overflow = Array.from({ length: RUNTIME_MODEL_CATALOG_MAX + 5 }, (_, i) => ({ value: `m-${i}` }));
    const nested = [null, [{ value: "m-0" }, { value: "  " }], ...overflow];
    expect(flattenAcpSelectOptions(nested)).toHaveLength(RUNTIME_MODEL_CATALOG_MAX);
    expect(flattenAcpSelectOptions("not-an-array")).toEqual([]);
    expect(flattenAcpSelectOptions([], 99)).toEqual([]);
  });

  it("detects auth error shapes without misclassifying generic -32000 server errors", () => {
    expect(isDevinAuthErrorPayload({ code: 401, message: "err" })).toBe(true);
    expect(isDevinAuthErrorPayload({ code: 403, message: "err" })).toBe(true);
    expect(isDevinAuthErrorPayload({ code: -32000, message: "Authentication required" })).toBe(true);
    expect(isDevinAuthErrorPayload({ code: -32000, message: "Database temporarily unavailable" })).toBe(false);
    expect(isDevinAuthErrorPayload({ code: -32603, message: "Please run devin auth login" })).toBe(true);
    expect(isDevinAuthErrorPayload({ code: -32603, data: { message: "Not authenticated" } })).toBe(true);
    expect(isDevinAuthErrorPayload({ code: -32603, data: "invalid api key" })).toBe(true);
    expect(isDevinAuthErrorPayload(new Error("Authentication required"))).toBe(true);
    expect(isDevinAuthErrorPayload({ code: -32603, message: "Transient internal failure" })).toBe(false);
  });
});

describe("probeDevinAcpCatalog", () => {
  it("runs initialize only when includeModels is false", async () => {
    const methods: string[] = [];
    const cleanup = vi.fn(async () => {});
    const proc = fakeProcess((p, msg) => {
      methods.push(msg.method as string);
      respond(p, msg, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    });

    await expect(probeDevinAcpCatalog("/opt/devin", {
      includeModels: false,
      spawn: () => proc,
      cleanup,
    })).resolves.toEqual({ status: "compatible" });
    expect(methods).toEqual(["initialize"]);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("spawns in-process ACP, probes per-model thought_level, replies to server requests, and deletes session", async () => {
    const methods: string[] = [];
    const replies: Record<string, unknown>[] = [];
    const cleanup = vi.fn(async () => {});
    let spawnCall: { command: string; args: string[] } | undefined;
    const proc = fakeProcess((p, msg) => {
      if (typeof msg.method === "string") methods.push(msg.method);
      else replies.push(msg);
      if (msg.method === "initialize") {
        respond(p, msg, {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: { delete: true } },
        });
      } else if (msg.method === "session/new") {
        p.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: {} })}\n`);
        p.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: "unk-1", method: "fs/read_text_file", params: {} })}\n`);
        respond(p, msg, makeDevinSession("kimi-k2-6", true));
      } else if (msg.method === "session/set_config_option") {
        const value = (msg.params as { value?: string })?.value ?? "swe-2-1-medium";
        respond(p, msg, { configOptions: makeDevinConfigOptions(value, true) });
      } else if (msg.method === "session/delete") {
        respond(p, msg, {});
      }
    });

    const result = await probeDevinAcpCatalog("/opt/devin", {
      cwd: "/tmp",
      spawn: (command, args) => {
        spawnCall = { command, args };
        return proc;
      },
      cleanup,
    });
    expect(spawnCall).toEqual({ command: "/opt/devin", args: ["acp", "--process-model", "in-process"] });
    expect(methods).toEqual(["initialize", "session/new", "session/set_config_option", "session/set_config_option", "session/delete"]);
    expect(replies).toContainEqual({ jsonrpc: "2.0", id: "perm-1", result: { outcome: { outcome: "cancelled" } } });
    expect(replies).toContainEqual({ jsonrpc: "2.0", id: "unk-1", error: { code: -32601, message: "Method not found" } });
    expect(result).toEqual({
      status: "compatible",
      reasoning: {
        updateMode: "live_next_turn",
        defaultModelId: "kimi-k2-6",
        models: [
          {
            id: "swe-2-1-medium",
            displayName: "SWE-2.1",
            defaultReasoningEffort: "medium",
            supportedReasoningEfforts: [
              { value: "low", description: "Low" },
              { value: "medium", description: "Medium" },
              { value: "high", description: "High" },
              { value: "xhigh", description: "XHigh" },
              { value: "max", description: "Max" },
              { value: "custom_tier", description: "Custom" },
            ],
          },
          {
            id: "claude-opus-5-5-medium",
            displayName: "Claude Opus 5.5",
            defaultReasoningEffort: "high",
            supportedReasoningEfforts: [
              { value: "low", description: "Low" },
              { value: "medium", description: "Medium" },
              { value: "high", description: "High" },
            ],
          },
          { id: "kimi-k2-6", displayName: "Kimi K2.6", supportedReasoningEfforts: [] },
        ],
      },
    });
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("degrades gracefully on per-model probe errors, maxModelProbes cap, missing delete, and transport errors during delete", async () => {
    const partialFail = fakeProcess((p, msg) => {
      if (msg.method === "initialize") {
        respond(p, msg, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
      } else if (msg.method === "session/new") {
        respond(p, msg, makeDevinSession("swe-2-1-medium", true));
      } else if (msg.method === "session/set_config_option") {
        const value = (msg.params as { value?: string })?.value;
        if (value === "claude-opus-5-5-medium") failJsonRpc(p, msg, "model restricted", { code: -32000 });
        else respond(p, msg, { configOptions: makeDevinConfigOptions(value, true) });
      }
    });
    await expect(probeDevinAcpCatalog(undefined, { spawn: () => partialFail, cleanup: async () => {} }))
      .resolves.toMatchObject({
        status: "compatible",
        reasoning: {
          updateMode: "live_next_turn",
          models: [
            expect.objectContaining({ id: "swe-2-1-medium" }),
            expect.objectContaining({ id: "claude-opus-5-5-medium", supportedReasoningEfforts: [] }),
            expect.objectContaining({ id: "kimi-k2-6", supportedReasoningEfforts: [] }),
          ],
        },
      });

    const unsupportedSet = fakeProcess((p, msg) => {
      if (msg.method === "initialize") {
        respond(p, msg, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
      } else if (msg.method === "session/new") {
        respond(p, msg, makeDevinSession("swe-2-1-medium", true));
      } else if (msg.method === "session/set_config_option") {
        failJsonRpc(p, msg, "Method not found", { code: -32601 });
      }
    });
    await expect(probeDevinAcpCatalog(undefined, { spawn: () => unsupportedSet, cleanup: async () => {}, maxModelProbes: 1 }))
      .resolves.toMatchObject({ status: "compatible" });

    const hungDelete = fakeProcess((p, msg) => {
      if (msg.method === "initialize") {
        respond(p, msg, { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { delete: {} } } });
      } else if (msg.method === "session/new") {
        respond(p, msg, makeDevinSession("swe-2-1-medium", true));
      } else if (msg.method === "session/set_config_option") {
        respond(p, msg, { configOptions: makeDevinConfigOptions((msg.params as { value?: string })?.value, true) });
      }
    });
    await expect(probeDevinAcpCatalog(undefined, {
      spawn: () => hungDelete,
      cleanup: async () => {},
      deleteGraceMs: 5,
    })).resolves.toMatchObject({ status: "compatible" });

    const transportErrDuringDelete = fakeProcess((p, msg) => {
      if (msg.method === "initialize") {
        respond(p, msg, { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { delete: {} } } });
      } else if (msg.method === "session/new") {
        respond(p, msg, { sessionId: "s-legacy", models: { currentModelId: "swe-1-6-fast", availableModels: [{ modelId: "swe-1-6-fast" }] } });
      } else if (msg.method === "session/delete") {
        p.stdout.emit("error", new Error("pipe closed"));
      }
    });
    await expect(probeDevinAcpCatalog(undefined, {
      spawn: () => transportErrDuringDelete,
      cleanup: async () => {},
    })).resolves.toMatchObject({
      status: "compatible",
      reasoning: { defaultModelId: "swe-1-6-fast" },
    });
  });

  it.each([
    ["malformed json", (p: FakeProcess) => p.stdout.write("not-json\n"), "devin_acp_invalid_response"],
    ["omitted result", (p: FakeProcess, msg: Record<string, unknown>) => p.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id })}\n`), "devin_acp_invalid_response"],
    ["non-object result", (p: FakeProcess, msg: Record<string, unknown>) => respond(p, msg, "bad"), "devin_acp_invalid_response"],
    ["initialize error", (p: FakeProcess, msg: Record<string, unknown>) => failJsonRpc(p, msg, "init failed"), "devin_acp_initialize_failed"],
    ["protocol mismatch", (p: FakeProcess, msg: Record<string, unknown>) => respond(p, msg, { protocolVersion: 2, agentCapabilities: { loadSession: true } }), "devin_acp_protocol_incompatible"],
    ["missing loadSession", (p: FakeProcess, msg: Record<string, unknown>) => respond(p, msg, { protocolVersion: 1, agentCapabilities: { loadSession: false } }), "devin_acp_load_session_unsupported"],
  ] as const)("maps %s to %s", async (_name, onMessage, lastError) => {
    const cleanup = vi.fn(async () => {});
    await expect(probeDevinAcpCatalog(undefined, {
      spawn: () => fakeProcess(onMessage),
      cleanup,
      timeoutMs: 25,
    })).resolves.toEqual({ status: "unhealthy", lastError });
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("maps session auth, session error, missing sessionId, spawn, exit, output limit, transport, and timeout failures", async () => {
    const authFail = fakeProcess((p, msg) => {
      if (msg.method === "initialize") respond(p, msg, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
      else failJsonRpc(p, msg, "Authentication required; run devin auth login", { code: -32000 });
    });
    await expect(probeDevinAcpCatalog(undefined, { spawn: () => authFail, cleanup: async () => {} }))
      .resolves.toEqual({
        status: "unhealthy",
        lastError: "devin_acp_authentication_failed",
        lastErrorDetail: "Devin is not signed in. Run `devin auth login` and retry.",
      });

    const sessionFail = fakeProcess((p, msg) => {
      if (msg.method === "initialize") respond(p, msg, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
      else failJsonRpc(p, msg, "internal workspace failure", { code: -32000 });
    });
    await expect(probeDevinAcpCatalog(undefined, { spawn: () => sessionFail, cleanup: async () => {} }))
      .resolves.toEqual({ status: "unhealthy", lastError: "devin_acp_session_failed" });

    const missingId = fakeProcess((p, msg) => {
      if (msg.method === "initialize") respond(p, msg, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
      else respond(p, msg, { configOptions: [] });
    });
    await expect(probeDevinAcpCatalog(undefined, { spawn: () => missingId, cleanup: async () => {} }))
      .resolves.toEqual({ status: "unhealthy", lastError: "devin_acp_invalid_response" });

    await expect(probeDevinAcpCatalog(undefined, {
      spawn: () => { throw new Error("spawn boom"); },
    })).resolves.toEqual({ status: "unhealthy", lastError: "devin_acp_spawn_failed" });

    await expect(probeDevinAcpCatalog(undefined, {
      spawn: () => fakeProcess((p) => p.emit("exit", 1, null)),
      cleanup: async () => {},
    })).resolves.toEqual({ status: "unhealthy", lastError: "devin_acp_process_failed" });

    await expect(probeDevinAcpCatalog(undefined, {
      spawn: () => fakeProcess((p) => p.stdout.write("x".repeat(65))),
      cleanup: async () => {},
      outputMaxBytes: 64,
    })).resolves.toEqual({ status: "unhealthy", lastError: "devin_acp_output_limit" });

    const unavailable = fakeProcess(() => {});
    unavailable.stdin.end();
    await expect(probeDevinAcpCatalog(undefined, {
      spawn: () => unavailable,
      cleanup: async () => {},
    })).resolves.toEqual({ status: "unhealthy", lastError: "devin_acp_transport_unavailable" });

    await expect(probeDevinAcpCatalog(undefined, {
      spawn: () => fakeProcess(() => {}),
      cleanup: async () => {},
      timeoutMs: 5,
    })).resolves.toEqual({ status: "unhealthy", lastError: "devin_acp_probe_timeout" });

    const cleanupReject = fakeProcess((p, msg) => {
      if (msg.method === "initialize") respond(p, msg, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
      else respond(p, msg, { sessionId: "s-1", configOptions: [] });
    });
    await expect(probeDevinAcpCatalog(undefined, {
      spawn: () => cleanupReject,
      cleanup: async () => { throw new Error("cleanup boom"); },
    })).resolves.toEqual({ status: "unhealthy", lastError: "devin_acp_probe_failed" });
  });
});
