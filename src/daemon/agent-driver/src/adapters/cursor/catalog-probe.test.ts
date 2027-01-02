import { existsSync } from "node:fs";
import { RUNTIME_MODEL_CATALOG_MAX } from "../../internal/model-catalog.js";
import { describe, expect, it, vi } from "vitest";
import {
  createFakeAcpProcess,
  respondJsonRpc as respond,
  type FakeAcpProcess as FakeProcess,
} from "../../testing/acp-harness.js";
import {
  parseCursorAcpModelCatalog,
  probeCursorAcpCatalog,
  probeCursorAcpCatalogWithResult,
} from "./catalog-probe.js";

function fakeProcess(onMessage: (process: FakeProcess, message: Record<string, unknown>) => void): FakeProcess {
  return createFakeAcpProcess({ onMessage, pid: 4242, kill: vi.fn(() => true) });
}

describe("Cursor ACP model catalog", () => {
  it.each([1024, 1025])("keeps the complete catalog or truncates overflow (%s models)", (count) => {
    const models = Array.from({ length: count }, (_, index) => `model-${index}`);
    const catalog = parseCursorAcpModelCatalog({ configOptions: [{ id: "model", options: [null, { value: "default[]" }, { value: models[0] }, ...models.map((id) => ({ value: id }))] }] });
    expect(catalog?.models.map((model) => model.id)).toEqual(models.slice(0, RUNTIME_MODEL_CATALOG_MAX));
  });

  it("normalizes nested exact values, preserves duplicate labels, and omits ACP Auto", () => {
    expect(parseCursorAcpModelCatalog({
      sessionId: "probe",
      configOptions: [{
        id: "model",
        options: [
          { value: "default[]", name: "Auto" },
          [
            { value: "grok-4.6[effort=high,fast=true]", name: "grok-4.6" },
            { value: "grok-4.6[effort=max,fast=true]", name: "grok-4.6" },
          ],
          {
            name: "Anthropic",
            options: [{ value: "claude-opus-4.1", name: "Claude Opus 4.1" }],
          },
          { value: "claude-opus-4.1", name: "duplicate loses" },
          { value: "bad value", name: "invalid whitespace" },
        ],
      }],
    })).toEqual({
      updateMode: "unsupported",
      models: [
        {
          id: "grok-4.6[effort=high,fast=true]",
          displayName: "grok-4.6",
          supportedReasoningEfforts: [],
        },
        {
          id: "grok-4.6[effort=max,fast=true]",
          displayName: "grok-4.6",
          supportedReasoningEfforts: [],
        },
        {
          id: "claude-opus-4.1",
          displayName: "Claude Opus 4.1",
          supportedReasoningEfforts: [],
        },
      ],
    });
  });

  it("drops malformed labels without dropping exact values and truncates overflow", () => {
    expect(parseCursorAcpModelCatalog({
      configOptions: [{
        id: "model",
        options: [{ value: "gpt-5.6-sol", name: "x".repeat(257) }],
      }],
    })).toEqual({
      updateMode: "unsupported",
      models: [{ id: "gpt-5.6-sol", supportedReasoningEfforts: [] }],
    });
    expect(parseCursorAcpModelCatalog({
      configOptions: [{
        id: "model",
        options: Array.from({ length: RUNTIME_MODEL_CATALOG_MAX + 1 }, (_, index) => ({ value: `model-${index}` })),
      }],
    })?.models).toHaveLength(RUNTIME_MODEL_CATALOG_MAX);
  });

  it("uses only initialize/auth/session-new, returns exact ACP values, and cleans once", async () => {
    const messages: Record<string, unknown>[] = [];
    const cleanup = vi.fn(async () => {});
    const process = fakeProcess((proc, message) => {
      messages.push(message);
      if (message.method === "initialize") {
        respond(proc, message, {
          protocolVersion: 1,
          authMethods: [{ id: "cursor_login", name: "Cursor Login" }],
        });
      } else if (message.method === "authenticate") {
        respond(proc, message, null);
      } else if (message.method === "session/new") {
        respond(proc, message, {
          sessionId: "empty-probe-session",
          configOptions: [{
            id: "model",
            options: [{ value: "grok-4.6[effort=high,fast=true]", name: "grok-4.6" }],
          }],
        });
      }
    });
    const spawn = vi.fn(() => process);

    await expect(probeCursorAcpCatalog("/custom/cursor-agent", {
      cwd: "/safe/workspace",
      spawn,
      cleanup,
      timeoutMs: 100,
    })).resolves.toEqual({
      updateMode: "unsupported",
      models: [{
        id: "grok-4.6[effort=high,fast=true]",
        displayName: "grok-4.6",
        supportedReasoningEfforts: [],
      }],
    });
    expect(spawn).toHaveBeenCalledWith(
      "/custom/cursor-agent",
      ["acp", "--trust"],
      expect.objectContaining({ cwd: "/safe/workspace" }),
    );
    expect(messages.map((message) => message.method)).toEqual([
      "initialize",
      "authenticate",
      "session/new",
    ]);
    expect(messages.some((message) => message.method === "session/prompt")).toBe(false);
    expect(messages.at(-1)?.params).toEqual({ cwd: "/safe/workspace", mcpServers: [] });
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("fails non-fatally and cleans on protocol/auth errors, malformed output, size, exit races, and timeout", async () => {
    const cases = [
      (process: FakeProcess, message: Record<string, unknown>) => {
        if (message.method === "initialize") respond(process, message, { protocolVersion: 2, authMethods: [] });
      },
      (process: FakeProcess, message: Record<string, unknown>) => {
        if (message.method === "initialize") respond(process, message, { protocolVersion: 1, authMethods: [] });
      },
      (process: FakeProcess) => {
        process.stdout.write("not-json\n");
        process.emit("exit", 1, null);
        process.emit("error", new Error("late"));
      },
    ];

    for (const onMessage of cases) {
      const cleanup = vi.fn(async () => {});
      const process = fakeProcess(onMessage);
      await expect(probeCursorAcpCatalog(undefined, {
        spawn: () => process,
        cleanup,
        timeoutMs: 25,
      })).resolves.toBeUndefined();
      expect(cleanup).toHaveBeenCalledTimes(1);
    }

    const sizeCleanup = vi.fn(async () => {});
    const oversized = fakeProcess((process) => process.stdout.write("x".repeat(65)));
    await expect(probeCursorAcpCatalog(undefined, {
      spawn: () => oversized,
      cleanup: sizeCleanup,
      timeoutMs: 25,
      outputMaxBytes: 64,
    })).resolves.toBeUndefined();
    expect(sizeCleanup).toHaveBeenCalledTimes(1);

    const timeoutCleanup = vi.fn(async () => {});
    await expect(probeCursorAcpCatalog(undefined, {
      spawn: () => fakeProcess(() => {}),
      cleanup: timeoutCleanup,
      timeoutMs: 10,
    })).resolves.toBeUndefined();
    expect(timeoutCleanup).toHaveBeenCalledTimes(1);
  });

  it("covers spawn, write, session-id, stderr-size, and pidless cleanup failures", async () => {
    await expect(probeCursorAcpCatalog(undefined, {
      spawn: () => { throw new Error("spawn failed"); },
    })).resolves.toBeUndefined();

    const unwritable = fakeProcess(() => {});
    unwritable.stdin.write = vi.fn(() => { throw new Error("write failed"); });
    const writeCleanup = vi.fn(async () => {});
    await expect(probeCursorAcpCatalog(undefined, {
      spawn: () => unwritable,
      cleanup: writeCleanup,
      timeoutMs: 25,
    })).resolves.toBeUndefined();
    expect(writeCleanup).toHaveBeenCalledTimes(1);

    const invalidSessionCleanup = vi.fn(async () => {});
    const invalidSession = fakeProcess((process, message) => {
      if (message.method === "initialize") {
        respond(process, message, { protocolVersion: 1, authMethods: [{ id: "cursor_login" }] });
      } else if (message.method === "authenticate") {
        respond(process, message, null);
      } else if (message.method === "session/new") {
        respond(process, message, { sessionId: "" });
      }
    });
    await expect(probeCursorAcpCatalog(undefined, {
      spawn: () => invalidSession,
      cleanup: invalidSessionCleanup,
      timeoutMs: 25,
    })).resolves.toBeUndefined();
    expect(invalidSessionCleanup).toHaveBeenCalledTimes(1);

    const stderrCleanup = vi.fn(async () => {});
    const stderrOversized = fakeProcess((process) => process.stderr.write("x".repeat(65)));
    await expect(probeCursorAcpCatalog(undefined, {
      spawn: () => stderrOversized,
      cleanup: stderrCleanup,
      timeoutMs: 25,
      outputMaxBytes: 64,
    })).resolves.toBeUndefined();
    expect(stderrCleanup).toHaveBeenCalledTimes(1);

    const pidless = fakeProcess((process, message) => {
      if (message.method === "initialize") respond(process, message, { protocolVersion: 2 });
    });
    Object.defineProperty(pidless, "pid", { value: undefined });
    await expect(probeCursorAcpCatalog(undefined, {
      spawn: () => pidless,
      timeoutMs: 25,
    })).resolves.toBeUndefined();
    expect(pidless.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("isolates and cleans up a temporary probe directory when cwd is omitted", async () => {
    const observedCwds: string[] = [];
    const sessionCwds: string[] = [];
    const spawn = vi.fn((_command: string, _args: string[], opts: { cwd: string }) => {
      observedCwds.push(opts.cwd);
      expect(existsSync(opts.cwd)).toBe(true);
      return fakeProcess((proc, message) => {
        if (message.method === "initialize") {
          respond(proc, message, { protocolVersion: 1, authMethods: [{ id: "cursor_login" }] });
        } else if (message.method === "authenticate") {
          respond(proc, message, null);
        } else if (message.method === "session/new") {
          sessionCwds.push(String((message.params as { cwd?: unknown } | undefined)?.cwd));
          respond(proc, message, {
            sessionId: "isolated-probe",
            configOptions: [{ id: "model", options: [{ value: "claude-opus-4.1" }] }],
          });
        }
      });
    });

    await expect(probeCursorAcpCatalog(undefined, {
      spawn,
      cleanup: async () => {},
      timeoutMs: 100,
    })).resolves.toEqual({
      updateMode: "unsupported",
      models: [{ id: "claude-opus-4.1", supportedReasoningEfforts: [] }],
    });

    expect(observedCwds).toHaveLength(1);
    expect(observedCwds[0]).not.toBe(process.cwd());
    expect(sessionCwds).toEqual(observedCwds);
    expect(existsSync(observedCwds[0]!)).toBe(false);

    // Also cleans up the isolated temp directory when spawn throws synchronously.
    let failedSpawnCwd: string | undefined;
    await expect(probeCursorAcpCatalog(undefined, {
      spawn: (_command, _args, opts) => {
        failedSpawnCwd = opts.cwd;
        expect(existsSync(opts.cwd)).toBe(true);
        throw new Error("spawn ENOENT");
      },
    })).resolves.toBeUndefined();
    expect(failedSpawnCwd).toBeDefined();
    expect(existsSync(failedSpawnCwd!)).toBe(false);
  });
});

it.each([false, true])("waits for catalog cleanup and discards otherwise valid output on cleanup rejection=%s", async failCleanup => {
  let release!: () => void, reject!: (error: unknown) => void;
  const cleanup = vi.fn(() => new Promise<void>((yes, no) => { release = yes; reject = no; }));
  const process = fakeProcess((proc, message) => {
    if (message.method === "initialize") respond(proc, message, { protocolVersion: 1, authMethods: [{ id: "cursor_login" }] });
    else if (message.method === "authenticate") respond(proc, message, null);
    else if (message.method === "session/new") respond(proc, message, { sessionId: "catalog", configOptions: [{ id: "model", options: [{ value: "live-model" }] }] });
  });
  let settled = false;
  const pending = probeCursorAcpCatalog(undefined, { spawn: () => process, cleanup });
  void pending.then(() => { settled = true; });
  await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
  expect(settled).toBe(false);
  if (failCleanup) reject(new Error("cleanup rejected")); else release();
  if (failCleanup) await expect(pending).resolves.toBeUndefined();
  else await expect(pending).resolves.toMatchObject({ models: [{ id: "live-model" }] });
  expect(cleanup).toHaveBeenCalledOnce();
});

describe("probeCursorAcpCatalogWithResult error classification and deadlines", () => {
  it.each([
    ["linux", 12_000],
    ["win32", 30_000],
  ] as const)(
    "uses %s default deadline (%dms) and classifies timeout explicitly",
    async (platform, timeoutMs) => {
      vi.useFakeTimers();
      const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
      try {
        let settled = false;
        const pending = probeCursorAcpCatalogWithResult(undefined, {
          cwd: "/safe/workspace",
          spawn: () => fakeProcess(() => {}),
          cleanup: async () => {},
        }).then((value) => {
          settled = true;
          return value;
        });
        await vi.advanceTimersByTimeAsync(timeoutMs - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        const res = await pending;
        expect(res.reasoning).toBeUndefined();
        expect(res).toMatchObject({
          modelDiscoveryError: {
            reason: "timeout",
            code: "cursor_model_probe_timeout",
          },
        });
      } finally {
        platformSpy.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it(
    "classifies authenticate failure as auth_required, empty as parse_empty, and spawn/protocol/output_limit errors",
    async () => {
    const authFail = fakeProcess((proc, msg) => {
      if (msg.method === "initialize") {
        respond(proc, msg, { protocolVersion: 1, authMethods: [{ id: "cursor_login" }] });
      } else if (msg.method === "authenticate") {
        const errorFrame = JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: 401, message: "secret token" },
        });
        proc.stdout.write(`${errorFrame}\n`);
      }
    });
    const authRes = await probeCursorAcpCatalogWithResult(undefined, {
      cwd: "/safe/workspace",
      spawn: () => authFail,
      cleanup: async () => {},
      timeoutMs: 50,
    });
    expect(authRes).toMatchObject({
      modelDiscoveryError: {
        reason: "auth_required",
        code: "cursor_model_probe_auth_required",
      },
    });
    expect(authRes.modelDiscoveryError?.message).not.toContain("secret token");

    const emptyCatalog = fakeProcess((proc, msg) => {
      if (msg.method === "initialize") {
        respond(proc, msg, { protocolVersion: 1, authMethods: [{ id: "cursor_login" }] });
      } else if (msg.method === "authenticate") {
        respond(proc, msg, null);
      } else if (msg.method === "session/new") {
        respond(proc, msg, { sessionId: "empty", configOptions: [] });
      }
    });
    await expect(probeCursorAcpCatalogWithResult(undefined, {
      cwd: "/safe/workspace",
      spawn: () => emptyCatalog,
      cleanup: async () => {},
      timeoutMs: 50,
    })).resolves.toMatchObject({
      modelDiscoveryError: {
        reason: "parse_empty",
        code: "cursor_model_catalog_empty",
      },
    });

    await expect(probeCursorAcpCatalogWithResult(undefined, {
      cwd: "/safe/workspace",
      spawn: () => { throw new Error("ENOENT"); },
    })).resolves.toMatchObject({
      modelDiscoveryError: {
        reason: "spawn_error",
        code: "cursor_model_probe_spawn_error",
      },
    });

    const oversized = fakeProcess((proc) => proc.stdout.write("x".repeat(65)));
    await expect(probeCursorAcpCatalogWithResult(undefined, {
      cwd: "/safe/workspace",
      spawn: () => oversized,
      cleanup: async () => {},
      timeoutMs: 50,
      outputMaxBytes: 64,
    })).resolves.toMatchObject({
      modelDiscoveryError: {
        reason: "output_limit",
        code: "cursor_model_probe_output_limit",
      },
    });

    const noResult = fakeProcess((proc, msg) => {
      if (msg.method === "initialize") {
        proc.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id })}\n`);
      }
    });
    await expect(probeCursorAcpCatalogWithResult(undefined, {
      cwd: "/safe/workspace",
      spawn: () => noResult,
      cleanup: async () => {},
      timeoutMs: 50,
    })).resolves.toMatchObject({
      modelDiscoveryError: {
        reason: "protocol_error",
        code: "cursor_model_probe_protocol_error",
      },
    });
  });
});
