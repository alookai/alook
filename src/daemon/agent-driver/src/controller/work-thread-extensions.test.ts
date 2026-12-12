import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentDriverSdkWithRegistry } from "../sdk.js";
import { createAgentDriverRegistry } from "../registry.js";
import { createDefaultAgentDriverHost } from "../host/default-host.js";
import type { AdapterEvent, AdapterLaunchContext, BackendAdapter, LaneAdmission, RuntimeLane, RuntimeLaneEventMap, SpawnedProcessHandle } from "../internal/adapter.js";
import { prepareCliTransport } from "../internal/cli-transport.js";
import type { AgyCapabilities, AgyConfig, BuiltinBackendSpecs, ClaudeCapabilities, ClaudeConfig, CursorCapabilities, CursorConfig } from "../contract.js";
import { AgyAcpLane } from "../adapters/agy/acp-lane.js";
import { CursorAcpLane } from "../adapters/cursor/acp-lane.js";
import { buildClaudeArgs } from "../adapters/claude/launch.js";
import { ClaudeEventNormalizer } from "../adapters/claude/normalizer.js";
import { buildClaudeProviderIsolationEnv } from "../adapters/claude/provider-isolation.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alook-driver-wt-"));
  tempDirs.push(dir);
  return dir;
}

class StubLane implements RuntimeLane {
  currentSessionId: string | null = null;
  readonly startedTexts: string[] = [];
  private listeners = new Map<string, Array<(v: unknown) => void>>();

  async start(input: { text: string }): Promise<LaneAdmission> {
    this.startedTexts.push(input.text);
    return { ok: true, acceptedAs: "prompt", receipt: "stub:1" };
  }
  async send(): Promise<LaneAdmission> { return { ok: true, acceptedAs: "steer", receipt: "stub:2" }; }
  async interrupt(): Promise<boolean> { return true; }
  async stop(): Promise<void> {}
  on<K extends keyof RuntimeLaneEventMap>(event: K, listener: (value: RuntimeLaneEventMap[K]) => void): void {
    const list = this.listeners.get(event) ?? [];
    list.push(listener as (v: unknown) => void);
    this.listeners.set(event, list);
  }
  emit(event: AdapterEvent): void {
    for (const l of this.listeners.get("runtime_event") ?? []) l(event);
  }
}

const claudeCaps: ClaudeCapabilities = {
  modelSelection: "launchable",
  providerConfiguration: true,
  reasoningEffort: true,
  fastMode: true,
  disallowedTools: true,
  commandOverride: true,
  resume: "by_id",
  sessionLifetime: "persistent",
  midTurnDelivery: "steer",
  interrupt: true,
};

function makeRegistry(createAdapter: () => BackendAdapter<"claude", ClaudeConfig>) {
  return createAgentDriverRegistry<Pick<BuiltinBackendSpecs, "claude">>([{
    id: "claude",
    contractVersion: 2,
    capabilities: claudeCaps,
    createAdapter,
  }]);
}

afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Work Thread agent-driver extensions", () => {
  it("emits live deltas when streamDeltas is enabled, leaves user cwd untouched on append_only, and parses Claude stream_event", async () => {
    const lane = new StubLane();
    const captured: Array<AdapterLaunchContext<"claude", ClaudeConfig>> = [];
    const missingDir = path.join(makeTempDir(), "not-created");

    const sdk = createAgentDriverSdkWithRegistry({
      host: createDefaultAgentDriverHost(),
      registry: makeRegistry(() => ({
        id: "claude",
        instructionDelivery: { kind: "workspace_file", canonical: "AGENTS.md", aliases: ["CLAUDE.md"] },
        nativeAppendPrompt: false,
        execution: { lifetime: "session", transport: { kind: "stdio_stream", protocol: "test" }, wakeStart: "immediate", terminalOwnership: "vendor_message" },
        probe: () => ({ status: "healthy" }),
        openLane: async (ctx) => { captured.push(ctx); return lane; },
      })),
    });

    const opened = await sdk.open({
      backend: "claude",
      launch: {
        workingDirectory: missingDir,
        instructions: { format: "markdown", content: "Thread utility hint", delivery: "append_only" },
        launchId: "wt-1",
        streamDeltas: true,
      },
      config: { model: { kind: "default" }, provider: { kind: "default" }, mode: "default" },
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const events: Array<{ type: string; text?: string }> = [];
    const drain = (async () => {
      for await (const e of opened.session.events) {
        events.push({ type: e.type, ...("text" in e ? { text: e.text } : {}) });
      }
    })();

    await opened.session.start({ id: "m1", kind: "user", text: "hello" });
    expect(fs.existsSync(missingDir)).toBe(false);
    expect(lane.startedTexts[0]).toBe("<alook_context>\nThread utility hint\n</alook_context>\n\nhello");
    expect(captured[0]?.instructionDelivery).toBe("append_only");

    lane.emit({ kind: "assistant_reasoning_delta", text: "think" });
    lane.emit({ kind: "assistant_message_delta", text: "hi " });
    lane.emit({ kind: "assistant_message_delta", text: "there" });
    lane.emit({ kind: "turn_end", sessionId: "s1", turnOwner: "stub:1", outcome: "success" });

    await opened.session.stop({ reason: "shutdown", forceAfterMs: 50 });
    await drain;

    expect(events.filter((e) => e.type === "assistant_reasoning_delta")).toEqual([{ type: "assistant_reasoning_delta", text: "think" }]);
    expect(events.filter((e) => e.type === "assistant_message_delta")).toEqual([
      { type: "assistant_message_delta", text: "hi " },
      { type: "assistant_message_delta", text: "there" },
    ]);

    // prepareCliTransport keeps user cwd clean on append_only.
    const repoDir = makeTempDir();
    const voucherDir = makeTempDir();
    const tokenFile = path.join(voucherDir, "voucher.token");
    const fakeCli = path.join(voucherDir, "alook");
    fs.writeFileSync(tokenFile, "vch_x");
    fs.writeFileSync(fakeCli, "#!/bin/sh\n", { mode: 0o755 });
    const prepared = await prepareCliTransport({
      backend: "claude",
      agentId: "work:ch1",
      launchId: "wt-clean",
      workingDirectory: repoDir,
      instructionDelivery: "append_only",
      standingPrompt: "",
      prompt: "hi",
      config: { model: { kind: "default" }, provider: { kind: "default" }, mode: "default" },
      prepared: {
        executablePath: fakeCli,
        environmentLayers: {
          base: { PATH: process.env.PATH },
          hostStatic: {},
          identityProtected: {},
          platformProtected: { ALOOK_CLI: fakeCli },
          runtimeProtected: {},
          networkProtected: { PATH: process.env.PATH },
          credentialSensitive: { ALOOK_PROXY_URL: "http://127.0.0.1:1", ALOOK_PROXY_TOKEN_FILE: tokenFile },
        },
        async release() {},
      },
    } as unknown as AdapterLaunchContext<"claude", ClaudeConfig>);
    expect(fs.readdirSync(repoDir)).toEqual([]);
    expect(prepared.stateDir.startsWith(voucherDir)).toBe(true);

    // Claude args omit --disallowed-tools when explicitly empty and pass --append-system-prompt=...
    const args = buildClaudeArgs(
      { runtimeConfig: { model: { kind: "default" }, provider: { kind: "default" }, mode: "default", disallowedTools: "" } as ClaudeConfig },
      "--leading-dash-safe",
    );
    expect(args).not.toContain("--disallowed-tools");
    expect(args).toContain("--append-system-prompt=--leading-dash-safe");

    // Claude normalizer extracts text_delta & thinking_delta, deduplicates cumulative partial assistant snapshots,
    // and discards pending streamed content when API_ERROR_RE fires.
    const normalizer = new ClaudeEventNormalizer();
    expect(normalizer.normalizeLine(JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "plan" } },
    }))).toEqual([{ kind: "assistant_reasoning_delta", text: "plan" }]);
    expect(normalizer.normalizeLine(JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "ok" } },
    }))).toEqual([{ kind: "assistant_message_delta", text: "ok" }]);
    expect(normalizer.normalizeLine(JSON.stringify({
      type: "assistant",
      message: { id: "msg_1", content: [{ type: "thinking", thinking: "plan" }] },
    }))).toEqual([{ kind: "assistant_reasoning_completed", text: "plan" }]);
    expect(normalizer.normalizeLine(JSON.stringify({
      type: "assistant",
      message: { id: "msg_1", content: [{ type: "thinking", thinking: "plan" }, { type: "text", text: "ok" }] },
    }))).toEqual([{ kind: "assistant_message_completed", text: "ok" }]);

    // API Error suppression marks turn_end pendingContent: "discard".
    normalizer.beginTurn();
    normalizer.normalizeLine(JSON.stringify({
      type: "assistant",
      message: { id: "msg_err", content: [{ type: "text", text: "API Error: 529 overloaded" }] },
    }));
    const endEvents = normalizer.normalizeLine(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: 529 overloaded" }));
    expect(endEvents.find((e) => e.kind === "turn_end")).toMatchObject({ kind: "turn_end", pendingContent: "discard" });

    // buildClaudeProviderIsolationEnv never writes to user cwd on append_only.
    const customRepo = makeTempDir();
    const providerEnv = buildClaudeProviderIsolationEnv({
      backend: "claude",
      agentId: "work:ch2",
      launchId: "wt-prov",
      workingDirectory: customRepo,
      instructionDelivery: "append_only",
      standingPrompt: "",
      prompt: "hi",
      config: { runtimeConfig: { model: { kind: "default" }, provider: { kind: "custom_endpoint", baseUrl: "http://127.0.0.1:9", apiKeyEnv: "K" }, mode: "default" } },
      prepared: {
        environmentLayers: {
          base: {}, hostStatic: {}, identityProtected: {}, platformProtected: {}, runtimeProtected: {}, networkProtected: {},
          credentialSensitive: { ALOOK_PROXY_TOKEN_FILE: tokenFile },
        },
        async release() {},
      },
    } as unknown as AdapterLaunchContext<"claude", ClaudeConfig>);
    expect(fs.readdirSync(customRepo)).toEqual([]);
    expect(providerEnv.CLAUDE_CONFIG_DIR?.startsWith(voucherDir)).toBe(true);
  });

  it("gates ACP interactive permissions behind launch.interactivePermissions while keeping bot auto-approve untouched", async () => {
    const agyCaps: AgyCapabilities = {
      modelSelection: "launchable",
      providerConfiguration: false,
      reasoningEffort: true,
      fastMode: false,
      disallowedTools: false,
      commandOverride: true,
      resume: "by_id",
      sessionLifetime: "persistent",
      midTurnDelivery: "steer",
      interrupt: true,
    };

    const runScenario = async (interactivePermissions: boolean) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const sent: Array<Record<string, unknown>> = [];
      const procEmitter = new EventEmitter();
      const proc = Object.assign(procEmitter, {
        stdout,
        stderr,
        stdin: {
          destroyed: false,
          writable: true,
          writableEnded: false,
          write(chunk: string) {
            for (const line of chunk.split("\n")) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              sent.push(msg);
              if (msg.method === "initialize") {
                stdout.write(JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    protocolVersion: 1,
                    agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" },
                    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: true } },
                  },
                }) + "\n");
              } else if (msg.method === "session/new") {
                stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy_s1", configOptions: [] } }) + "\n");
              }
            }
          },
        },
        exitCode: null as number | null,
        signalCode: null as string | null,
        kill() {
          proc.exitCode = 0;
          procEmitter.emit("exit", 0, null);
          return true;
        },
      });

      const sdk = createAgentDriverSdkWithRegistry({
        host: createDefaultAgentDriverHost(),
        registry: createAgentDriverRegistry<Pick<BuiltinBackendSpecs, "agy">>([{
          id: "agy",
          contractVersion: 2,
          capabilities: agyCaps,
          createAdapter: () => ({
            id: "agy",
            instructionDelivery: { kind: "workspace_file", canonical: "AGENTS.md", aliases: [] },
            execution: { lifetime: "session", transport: { kind: "stdio_rpc", protocol: "agy.acp.v1" }, wakeStart: "immediate", terminalOwnership: "transport_request" },
            probe: () => ({ status: "healthy" }),
            openLane: async (ctx: AdapterLaunchContext<"agy", AgyConfig>) => new AgyAcpLane(
              { spawn: async () => ({ process: proc as unknown as SpawnedProcessHandle, stateHome: makeTempDir() }) },
              ctx,
              {
                executionReader: {
                  checkpoint: async () => ({ kind: "checkpoint" } as never),
                  terminal: async () => ({ outcome: "success" as const }),
                },
                activityReader: { activity: async () => "idle" as const },
              },
            ),
          } as unknown as BackendAdapter<"agy", AgyConfig>),
        }]),
      });

      const opened = await sdk.open({
        backend: "agy",
        launch: {
          workingDirectory: makeTempDir(),
          instructions: { format: "markdown", content: "", delivery: "append_only" },
          launchId: `wt-acp-${interactivePermissions ? "int" : "bot"}`,
          streamDeltas: true,
          ...(interactivePermissions ? { interactivePermissions: true } : {}),
        },
        config: { model: { kind: "default" } },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error("open failed");

      const events: Array<{ type: string; request?: { requestId: string; title: string; target?: string }; requestId?: string }> = [];
      const drain = (async () => {
        for await (const e of opened.session.events) {
          events.push(e as never);
        }
      })();

      await opened.session.start({ id: "m1", kind: "user", text: "run tests" });
      return { session: opened.session, stdout, sent, events, drain };
    };

    // 1. Interactive mode forwards permission as input_requested and waits for respondToInput.
    const interactive = await runScenario(true);
    interactive.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-42",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s1",
        toolCall: { title: "run_command", rawInput: { command: "pnpm test" } },
        options: [
          { optionId: "allow_once_id", name: "Allow once", kind: "allow_once" },
          { optionId: "deny_once_id", name: "Reject", kind: "reject_once" },
        ],
      },
    }) + "\n");

    await vi.waitFor(() => expect(interactive.events.some((e) => e.type === "input_requested")).toBe(true));
    expect(interactive.sent.some((m) => m.id === "perm-42")).toBe(false);
    const req = interactive.events.find((e) => e.type === "input_requested")!.request!;
    expect(req.title).toBe("Approve run_command");
    expect(req.target).toBe("pnpm test");

    expect(await interactive.session.respondToInput?.({ requestId: "missing", optionId: "allow_once_id" })).toEqual({ status: "not_found" });
    expect(await interactive.session.respondToInput?.({ requestId: req.requestId, optionId: "allow_once_id" })).toEqual({ status: "accepted" });
    expect(interactive.sent).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-42",
      result: { outcome: { outcome: "selected", optionId: "allow_once_id" } },
    });
    await vi.waitFor(() => expect(interactive.events.some((e) => e.type === "input_resolved" && e.requestId === req.requestId)).toBe(true));

    // Interrupting while a second permission is pending cancels it BEFORE session/cancel.
    interactive.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-99",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s1",
        toolCall: { title: "write_file", locations: [{ path: "src/app.ts" }] },
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      },
    }) + "\n");
    await vi.waitFor(() => expect(interactive.events.filter((e) => e.type === "input_requested")).toHaveLength(2));
    await interactive.session.interrupt({ requestId: "int-1", reason: "user_stop" });
    const cancelPermIdx = interactive.sent.findIndex((m) => m.id === "perm-99");
    const cancelPromptIdx = interactive.sent.findIndex((m) => m.method === "session/cancel");
    expect(cancelPermIdx).toBeGreaterThan(-1);
    expect(cancelPromptIdx).toBeGreaterThan(cancelPermIdx);
    expect(interactive.sent[cancelPermIdx]).toEqual({
      jsonrpc: "2.0",
      id: "perm-99",
      result: { outcome: { outcome: "cancelled" } },
    });
    await interactive.session.stop({ reason: "shutdown", forceAfterMs: 50 });
    await interactive.drain;
    expect(await interactive.session.respondToInput?.({ requestId: req.requestId, approved: true })).toEqual({ status: "closed" });

    // 2. Default bot mode (interactivePermissions omitted) keeps instant auto-approve with zero input_requested events.
    const bot = await runScenario(false);
    bot.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-bot",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s1",
        options: [{ optionId: "allow_bot", kind: "allow_once" }],
      },
    }) + "\n");
    await vi.waitFor(() => expect(bot.sent).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-bot",
      result: { outcome: { outcome: "selected", optionId: "allow_bot" } },
    }));
    expect(bot.events.some((e) => e.type === "input_requested")).toBe(false);
    await bot.session.stop({ reason: "shutdown", forceAfterMs: 50 });
    await bot.drain;

    // 3. Whitespace-padded JSON-RPC id and colliding >64-char optionIds disambiguate cleanly and echo exact raw optionId.
    const edge = await runScenario(true);
    const longPrefix = "a".repeat(66);
    const optA = `${longPrefix}_alpha`;
    const optB = `${longPrefix}_beta`;
    edge.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "  perm-trim  ",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s1",
        options: [
          { optionId: optA, name: "Alpha", kind: "allow_once" },
          { optionId: optB, name: "Beta", kind: "reject_once" },
        ],
      },
    }) + "\n");
    await vi.waitFor(() => expect(edge.events.some((e) => e.type === "input_requested")).toBe(true));
    const edgeReq = edge.events.find((e) => e.type === "input_requested")!.request! as unknown as {
      requestId: string;
      options: Array<{ id: string }>;
    };
    expect(edgeReq.requestId).toBe("acp:perm-trim");
    expect(edgeReq.options).toHaveLength(2);
    expect(edgeReq.options[0]!.id).not.toBe(edgeReq.options[1]!.id);
    expect(await edge.session.respondToInput?.({ requestId: edgeReq.requestId, optionId: edgeReq.options[1]!.id })).toEqual({ status: "accepted" });
    expect(edge.sent).toContainEqual({
      jsonrpc: "2.0",
      id: "  perm-trim  ",
      result: { outcome: { outcome: "selected", optionId: optB } },
    });

    // 4. P1-4: approved:true prefers allow_once over allow_always, approved:false prefers reject_once over reject_always,
    //    and omitting both sends cancelled; P2-3: ["a", "a_2", "a"] deduplicates cleanly without collision.
    edge.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-pref-allow",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s1",
        options: [
          { optionId: "always_allow", name: "Always", kind: "allow_always" },
          { optionId: "once_allow", name: "Once", kind: "allow_once" },
          { optionId: "always_deny", name: "Always deny", kind: "reject_always" },
          { optionId: "once_deny", name: "Once deny", kind: "reject_once" },
        ],
      },
    }) + "\n");
    await vi.waitFor(() => expect(edge.events.some((e) => e.type === "input_requested" && e.request?.requestId === "acp:perm-pref-allow")).toBe(true));
    expect(await edge.session.respondToInput?.({ requestId: "acp:perm-pref-allow", approved: true })).toEqual({ status: "accepted" });
    expect(edge.sent).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-pref-allow",
      result: { outcome: { outcome: "selected", optionId: "once_allow" } },
    });

    edge.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-pref-deny",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s1",
        options: [
          { optionId: "a", name: "A", kind: "reject_always" },
          { optionId: "a_2", name: "A2", kind: "default" },
          { optionId: "a", name: "A dup", kind: "reject_once" },
        ],
      },
    }) + "\n");
    await vi.waitFor(() => expect(edge.events.some((e) => e.type === "input_requested" && e.request?.requestId === "acp:perm-pref-deny")).toBe(true));
    const dupReq = edge.events.find((e) => e.type === "input_requested" && e.request?.requestId === "acp:perm-pref-deny")!.request as unknown as {
      options: Array<{ id: string }>;
    };
    expect(dupReq.options.map((o) => o.id)).toEqual(["a", "a_2", "a_3"]);
    expect(await edge.session.respondToInput?.({ requestId: "acp:perm-pref-deny", approved: false })).toEqual({ status: "accepted" });
    expect(edge.sent).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-pref-deny",
      result: { outcome: { outcome: "selected", optionId: "a" } },
    });

    edge.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-cancel-explicit",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s1",
        options: [{ optionId: "always_deny", name: "Always deny", kind: "reject_always" }],
      },
    }) + "\n");
    await vi.waitFor(() => expect(edge.events.some((e) => e.type === "input_requested" && e.request?.requestId === "acp:perm-cancel-explicit")).toBe(true));
    expect(await edge.session.respondToInput?.({ requestId: "acp:perm-cancel-explicit" })).toEqual({ status: "accepted" });
    expect(edge.sent).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-cancel-explicit",
      result: { outcome: { outcome: "cancelled" } },
    });

    // 5. P1-1 & post-interrupt/verifyLoop race: Under interactivePermissions:true, permission arriving
    //    after interrupt() (while prompt is still settling) OR out-of-prompt ALWAYS replies cancelled.
    await edge.session.interrupt({ requestId: "int-late", reason: "user_stop" });
    edge.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-after-interrupt",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s1",
        options: [{ optionId: "allow_late", kind: "allow_once" }],
      },
    }) + "\n");
    await vi.waitFor(() => expect(edge.sent).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-after-interrupt",
      result: { outcome: { outcome: "cancelled" } },
    }));
    expect(edge.events.some((e) => e.type === "input_requested" && e.request?.requestId === "acp:perm-after-interrupt")).toBe(false);

    const promptMsg = edge.sent.find((m) => m.method === "session/prompt")!;
    edge.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: promptMsg.id, result: { stopReason: "cancelled" } }) + "\n");
    await vi.waitFor(() => expect(edge.session.snapshot().state).toBe("idle"));
    edge.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-out-of-prompt",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s1",
        options: [{ optionId: "allow_bg", kind: "allow_once" }],
      },
    }) + "\n");
    await vi.waitFor(() => expect(edge.sent).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-out-of-prompt",
      result: { outcome: { outcome: "cancelled" } },
    }));
    expect(edge.events.some((e) => e.type === "input_requested" && e.request?.requestId === "acp:perm-out-of-prompt")).toBe(false);

    await edge.session.stop({ reason: "shutdown", forceAfterMs: 50 });
    await edge.drain;
  });

  it("handles ACP multi-prompt steer and interrupt interactive permission lifecycles on Agy and Cursor", async () => {
    const agyCaps: AgyCapabilities = {
      modelSelection: "launchable",
      providerConfiguration: false,
      reasoningEffort: true,
      fastMode: false,
      disallowedTools: false,
      commandOverride: true,
      resume: "by_id",
      sessionLifetime: "persistent",
      midTurnDelivery: "steer",
      interrupt: true,
    };
    const cursorCaps: CursorCapabilities = {
      modelSelection: "launchable",
      providerConfiguration: false,
      reasoningEffort: false,
      fastMode: false,
      disallowedTools: false,
      commandOverride: true,
      resume: "by_id",
      sessionLifetime: "persistent",
      midTurnDelivery: "steer",
      interrupt: true,
    };

    const openAgy = async (launchId: string) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const sent: Array<Record<string, unknown>> = [];
      const procEmitter = new EventEmitter();
      const proc = Object.assign(procEmitter, {
        stdout,
        stderr,
        stdin: {
          destroyed: false,
          writable: true,
          writableEnded: false,
          write(chunk: string) {
            for (const line of chunk.split("\n")) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line) as Record<string, unknown>;
              sent.push(msg);
              if (msg.method === "initialize") {
                stdout.write(JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    protocolVersion: 1,
                    agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" },
                    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: true } },
                  },
                }) + "\n");
              } else if (msg.method === "session/new") {
                stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy_s_multi", configOptions: [] } }) + "\n");
              }
            }
          },
        },
        exitCode: null as number | null,
        signalCode: null as string | null,
        kill() {
          proc.exitCode = 0;
          procEmitter.emit("exit", 0, null);
          return true;
        },
      });
      const sdk = createAgentDriverSdkWithRegistry({
        host: createDefaultAgentDriverHost(),
        registry: createAgentDriverRegistry<Pick<BuiltinBackendSpecs, "agy">>([{
          id: "agy",
          contractVersion: 2,
          capabilities: agyCaps,
          createAdapter: () => ({
            id: "agy",
            instructionDelivery: { kind: "workspace_file", canonical: "AGENTS.md", aliases: [] },
            execution: { lifetime: "session", transport: { kind: "stdio_rpc", protocol: "agy.acp.v1" }, wakeStart: "immediate", terminalOwnership: "transport_request" },
            probe: () => ({ status: "healthy" }),
            openLane: async (ctx: AdapterLaunchContext<"agy", AgyConfig>) => new AgyAcpLane(
              { spawn: async () => ({ process: proc as unknown as SpawnedProcessHandle, stateHome: makeTempDir() }) },
              ctx,
              {
                executionReader: {
                  checkpoint: async () => ({ kind: "checkpoint" } as never),
                  terminal: async () => ({ outcome: "success" as const }),
                },
                activityReader: { activity: async () => "idle" as const },
              },
            ),
          } as unknown as BackendAdapter<"agy", AgyConfig>),
        }]),
      });
      const opened = await sdk.open({
        backend: "agy",
        launch: {
          workingDirectory: makeTempDir(),
          instructions: { format: "markdown", content: "", delivery: "append_only" },
          launchId,
          streamDeltas: true,
          interactivePermissions: true,
        },
        config: { model: { kind: "default" } },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error("open agy failed");
      const events: Array<{ type: string; request?: { requestId: string }; requestId?: string }> = [];
      const drain = (async () => {
        for await (const e of opened.session.events) events.push(e as never);
      })();
      await opened.session.start({ id: "root_1", kind: "user", text: "root task" });
      return { session: opened.session, stdout, sent, events, drain };
    };

    // (a) Agy early steer return (end_turn and -32602) while root prompt continues -> subsequent approval succeeds.
    const agyEarlySteer = await openAgy("wt-acp-agy-early-steer");
    expect(await agyEarlySteer.session.send({ id: "st_1", kind: "user", text: "steer 1", delivery: "steer_only" }))
      .toMatchObject({ status: "accepted", delivery: "steer" });
    expect(await agyEarlySteer.session.send({ id: "st_2", kind: "user", text: "steer 2", delivery: "steer_only" }))
      .toMatchObject({ status: "accepted", delivery: "steer" });
    const agyPrompts = agyEarlySteer.sent.filter((m) => m.method === "session/prompt");
    expect(agyPrompts).toHaveLength(3);
    const [rootPrompt, steerEndTurn, steerRejected] = agyPrompts;

    // Both steers settle early while root prompt is still running.
    agyEarlySteer.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: steerEndTurn!.id, result: { stopReason: "end_turn" } }) + "\n");
    agyEarlySteer.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: steerRejected!.id, error: { code: -32602, message: "Rejected steer" } }) + "\n");
    await new Promise((r) => setTimeout(r, 15));

    // Subsequent permission for the still-running root prompt MUST be forwarded and accepted.
    agyEarlySteer.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-after-early-steer",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s_multi",
        toolCall: { title: "run_command", rawInput: { command: "pnpm test" } },
        options: [{ optionId: "allow_once_id", name: "Allow once", kind: "allow_once" }],
      },
    }) + "\n");
    await vi.waitFor(() => expect(agyEarlySteer.events.some((e) => e.type === "input_requested" && e.request?.requestId === "acp:perm-after-early-steer")).toBe(true));
    expect(agyEarlySteer.sent.some((m) => m.id === "perm-after-early-steer")).toBe(false);
    expect(await agyEarlySteer.session.respondToInput?.({ requestId: "acp:perm-after-early-steer", optionId: "allow_once_id" }))
      .toEqual({ status: "accepted" });
    expect(agyEarlySteer.sent).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-after-early-steer",
      result: { outcome: { outcome: "selected", optionId: "allow_once_id" } },
    });

    agyEarlySteer.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: rootPrompt!.id, result: { stopReason: "end_turn" } }) + "\n");
    await vi.waitFor(() => expect(agyEarlySteer.session.snapshot().state).toBe("idle"));
    await agyEarlySteer.session.stop({ reason: "shutdown", forceAfterMs: 50 });
    await agyEarlySteer.drain;

    // (b) Agy steer + interrupt() (early steer settles while root still cancelling) -> late permission replies cancelled.
    const agySteerInt = await openAgy("wt-acp-agy-steer-interrupt");
    expect(await agySteerInt.session.send({ id: "st_int", kind: "user", text: "steer before int", delivery: "steer_only" }))
      .toMatchObject({ status: "accepted", delivery: "steer" });
    const [rootIntPrompt, steerIntPrompt] = agySteerInt.sent.filter((m) => m.method === "session/prompt");
    await agySteerInt.session.interrupt({ requestId: "int-multi", reason: "user_stop" });

    // Early steer settles while root prompt is still cancelling.
    agySteerInt.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: steerIntPrompt!.id, result: { stopReason: "cancelled" } }) + "\n");
    await new Promise((r) => setTimeout(r, 15));

    // Late permission arriving before root settles MUST be auto-cancelled.
    agySteerInt.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-late-after-steer-int",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s_multi",
        options: [{ optionId: "allow_late", name: "Allow", kind: "allow_once" }],
      },
    }) + "\n");
    await vi.waitFor(() => expect(agySteerInt.sent).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-late-after-steer-int",
      result: { outcome: { outcome: "cancelled" } },
    }));
    expect(agySteerInt.events.some((e) => e.type === "input_requested" && e.request?.requestId === "acp:perm-late-after-steer-int")).toBe(false);

    // Once root settles, interruptedActiveTurn resets cleanly so the next turn allows approvals again.
    agySteerInt.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: rootIntPrompt!.id, result: { stopReason: "cancelled" } }) + "\n");
    await vi.waitFor(() => expect(agySteerInt.session.snapshot().state).toBe("idle"));
    expect(await agySteerInt.session.send({ id: "root_2", kind: "user", text: "fresh turn" }))
      .toMatchObject({ status: "accepted", delivery: "prompt" });
    agySteerInt.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-fresh-turn",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s_multi",
        options: [{ optionId: "allow_fresh", name: "Allow", kind: "allow_once" }],
      },
    }) + "\n");
    await vi.waitFor(() => expect(agySteerInt.events.some((e) => e.type === "input_requested" && e.request?.requestId === "acp:perm-fresh-turn")).toBe(true));
    await agySteerInt.session.stop({ reason: "shutdown", forceAfterMs: 50 });
    await agySteerInt.drain;

    // (c) Cursor steer supersedes root prompt and completes before superseded root settles -> pending permission is cancelled immediately.
    const curStdout = new PassThrough();
    const curStderr = new PassThrough();
    const curSent: Array<Record<string, unknown>> = [];
    const curEmitter = new EventEmitter();
    const curProc = Object.assign(curEmitter, {
      stdout: curStdout,
      stderr: curStderr,
      stdin: {
        destroyed: false,
        writable: true,
        writableEnded: false,
        write(chunk: string) {
          for (const line of chunk.split("\n")) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line) as Record<string, unknown>;
            curSent.push(msg);
            if (msg.method === "initialize") {
              curStdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true },
                  authMethods: [{ id: "cursor_login" }],
                },
              }) + "\n");
            } else if (msg.method === "authenticate") {
              curStdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
            } else if (msg.method === "session/new") {
              curStdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cur_s_multi", configOptions: [] } }) + "\n");
            }
          }
        },
      },
      exitCode: null as number | null,
      signalCode: null as string | null,
      kill() {
        curProc.exitCode = 0;
        curEmitter.emit("exit", 0, null);
        return true;
      },
    });
    const curSdk = createAgentDriverSdkWithRegistry({
      host: createDefaultAgentDriverHost(),
      registry: createAgentDriverRegistry<Pick<BuiltinBackendSpecs, "cursor">>([{
        id: "cursor",
        contractVersion: 2,
        capabilities: cursorCaps,
        createAdapter: () => ({
          id: "cursor",
          instructionDelivery: { kind: "workspace_file", canonical: "AGENTS.md", aliases: [] },
          execution: { lifetime: "session", transport: { kind: "stdio_rpc", protocol: "cursor.acp.v1" }, wakeStart: "immediate", terminalOwnership: "transport_request" },
          probe: () => ({ status: "healthy" }),
          openLane: async (ctx: AdapterLaunchContext<"cursor", CursorConfig>) => new CursorAcpLane(
            { spawn: async () => ({ process: curProc as unknown as SpawnedProcessHandle }) },
            ctx,
          ),
        } as unknown as BackendAdapter<"cursor", CursorConfig>),
      }]),
    });
    const curOpened = await curSdk.open({
      backend: "cursor",
      launch: {
        workingDirectory: makeTempDir(),
        instructions: { format: "markdown", content: "", delivery: "append_only" },
        launchId: "wt-acp-cursor-steer-cancel",
        streamDeltas: true,
        interactivePermissions: true,
      },
      config: { model: { kind: "default" } },
    });
    expect(curOpened.ok).toBe(true);
    if (!curOpened.ok) throw new Error("open cursor failed");
    const curEvents: Array<{ type: string; request?: { requestId: string }; requestId?: string }> = [];
    const curDrain = (async () => {
      for await (const e of curOpened.session.events) curEvents.push(e as never);
    })();
    await curOpened.session.start({ id: "cur_root", kind: "user", text: "cursor root" });
    expect(await curOpened.session.send({ id: "cur_steer", kind: "user", text: "cursor steer", delivery: "steer_only" }))
      .toMatchObject({ status: "accepted", delivery: "steer" });
    const [curRootPrompt, curSteerPrompt] = curSent.filter((m) => m.method === "session/prompt");
    expect(curRootPrompt).toBeDefined();
    expect(curSteerPrompt).toBeDefined();

    // Pending permission arrives during the active steer.
    curStdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-cur-pending",
      method: "session/request_permission",
      params: {
        sessionId: "cur_s_multi",
        toolCall: { title: "edit_file" },
        options: [{ optionId: "allow_cur", name: "Allow", kind: "allow_once" }],
      },
    }) + "\n");
    await vi.waitFor(() => expect(curEvents.some((e) => e.type === "input_requested" && e.request?.requestId === "acp:perm-cur-pending")).toBe(true));

    // Steer completes BEFORE the superseded root prompt settles -> pending permission MUST cancel immediately!
    curStdout.write(JSON.stringify({ jsonrpc: "2.0", id: curSteerPrompt!.id, result: { stopReason: "end_turn" } }) + "\n");
    await vi.waitFor(() => expect(curSent).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-cur-pending",
      result: { outcome: { outcome: "cancelled" } },
    }));
    await vi.waitFor(() => expect(curEvents.some((e) => e.type === "input_resolved" && e.requestId === "acp:perm-cur-pending")).toBe(true));

    // Late permission while only superseded root remains pending MUST also cancel.
    curStdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-cur-stale-root",
      method: "session/request_permission",
      params: {
        sessionId: "cur_s_multi",
        options: [{ optionId: "allow_cur", name: "Allow", kind: "allow_once" }],
      },
    }) + "\n");
    await vi.waitFor(() => expect(curSent).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-cur-stale-root",
      result: { outcome: { outcome: "cancelled" } },
    }));

    // Superseded root finally settles cleanly.
    curStdout.write(JSON.stringify({ jsonrpc: "2.0", id: curRootPrompt!.id, result: { stopReason: "cancelled" } }) + "\n");
    await curOpened.session.stop({ reason: "shutdown", forceAfterMs: 50 });
    await curDrain;
  });

  it("cancels permissions during Agy verifyLoop without letting interrupt() poison Turn 2 approvals", async () => {
    const agyCaps: AgyCapabilities = {
      modelSelection: "launchable",
      providerConfiguration: false,
      reasoningEffort: true,
      fastMode: false,
      disallowedTools: false,
      commandOverride: true,
      resume: "by_id",
      sessionLifetime: "persistent",
      midTurnDelivery: "steer",
      interrupt: true,
    };
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const sent: Array<Record<string, unknown>> = [];
    const procEmitter = new EventEmitter();
    const proc = Object.assign(procEmitter, {
      stdout,
      stderr,
      stdin: {
        destroyed: false,
        writable: true,
        writableEnded: false,
        write(chunk: string) {
          for (const line of chunk.split("\n")) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line) as Record<string, unknown>;
            sent.push(msg);
            if (msg.method === "initialize") {
              stdout.write(JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" },
                  agentCapabilities: { loadSession: true, sessionCapabilities: { resume: true } },
                },
              }) + "\n");
            } else if (msg.method === "session/new") {
              stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy_s_verify", configOptions: [] } }) + "\n");
            }
          }
        },
      },
      exitCode: null as number | null,
      signalCode: null as string | null,
      kill() {
        proc.exitCode = 0;
        procEmitter.emit("exit", 0, null);
        return true;
      },
    });

    let terminalCalls = 0;
    let firstTerminalStarted!: () => void;
    const firstTerminalStartedPromise = new Promise<void>((resolve) => {
      firstTerminalStarted = resolve;
    });
    let resolveFirstTerminal!: (value: { outcome: "success" }) => void;

    const sdk = createAgentDriverSdkWithRegistry({
      host: createDefaultAgentDriverHost(),
      registry: createAgentDriverRegistry<Pick<BuiltinBackendSpecs, "agy">>([{
        id: "agy",
        contractVersion: 2,
        capabilities: agyCaps,
        createAdapter: () => ({
          id: "agy",
          instructionDelivery: { kind: "workspace_file", canonical: "AGENTS.md", aliases: [] },
          execution: { lifetime: "session", transport: { kind: "stdio_rpc", protocol: "agy.acp.v1" }, wakeStart: "immediate", terminalOwnership: "transport_request" },
          probe: () => ({ status: "healthy" }),
          openLane: async (ctx: AdapterLaunchContext<"agy", AgyConfig>) => new AgyAcpLane(
            { spawn: async () => ({ process: proc as unknown as SpawnedProcessHandle, stateHome: makeTempDir() }) },
            ctx,
            {
              executionReader: {
                checkpoint: async () => ({ kind: "checkpoint" } as never),
                terminal: async () => {
                  terminalCalls += 1;
                  if (terminalCalls === 1) {
                    firstTerminalStarted();
                    return await new Promise<{ outcome: "success" }>((resolve) => {
                      resolveFirstTerminal = resolve;
                    });
                  }
                  return { outcome: "success" as const };
                },
              },
              activityReader: { activity: async () => "idle" as const },
            },
          ),
        } as unknown as BackendAdapter<"agy", AgyConfig>),
      }]),
    });

    const opened = await sdk.open({
      backend: "agy",
      launch: {
        workingDirectory: makeTempDir(),
        instructions: { format: "markdown", content: "", delivery: "append_only" },
        launchId: "wt-acp-agy-verify-loop",
        streamDeltas: true,
        interactivePermissions: true,
      },
      config: { model: { kind: "default" } },
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) throw new Error("open agy failed");

    const events: Array<{ type: string; request?: { requestId: string }; requestId?: string }> = [];
    const drain = (async () => {
      for await (const e of opened.session.events) events.push(e as never);
    })();

    await opened.session.start({ id: "t1", kind: "user", text: "turn 1" });
    const [turn1Prompt] = sent.filter((m) => m.method === "session/prompt");
    expect(turn1Prompt).toBeDefined();

    // Settle Turn 1 prompt RPC so hasPendingPrompt() is false while verifyLoop() keeps currentPromptRequestId non-null.
    stdout.write(JSON.stringify({ jsonrpc: "2.0", id: turn1Prompt!.id, result: { stopReason: "end_turn" } }) + "\n");
    await firstTerminalStartedPromise;
    expect(opened.session.snapshot().state).toBe("working");

    // 1. Permission arriving during verifyLoop() MUST be cancelled with zero input_requested events.
    stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-during-verify",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s_verify",
        toolCall: { title: "run_command", rawInput: { command: "echo late" } },
        options: [{ optionId: "allow_late", name: "Allow", kind: "allow_once" }],
      },
    }) + "\n");
    await vi.waitFor(() => expect(sent).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-during-verify",
      result: { outcome: { outcome: "cancelled" } },
    }));
    expect(events.filter((e) => e.type === "input_requested")).toHaveLength(0);

    // 2. interrupt() during verifyLoop() sends session/cancel without poisoning interruptedActiveTurn.
    await opened.session.interrupt({ requestId: "int-during-verify", reason: "user_stop" });
    expect(sent.some((m) => m.method === "session/cancel")).toBe(true);

    // 3. Once verifyLoop() resolves and Turn 2 starts, Turn 2 permission emits input_requested and approves cleanly.
    resolveFirstTerminal({ outcome: "success" });
    await vi.waitFor(() => expect(opened.session.snapshot().state).toBe("idle"));

    expect(await opened.session.send({ id: "t2", kind: "user", text: "turn 2" }))
      .toMatchObject({ status: "accepted", delivery: "prompt" });
    const promptsAfterTurn2 = sent.filter((m) => m.method === "session/prompt");
    expect(promptsAfterTurn2).toHaveLength(2);
    const turn2Prompt = promptsAfterTurn2[1]!;

    stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: "perm-turn-2",
      method: "session/request_permission",
      params: {
        sessionId: "agy_s_verify",
        toolCall: { title: "run_command", rawInput: { command: "pnpm test" } },
        options: [{ optionId: "allow_turn_2", name: "Allow once", kind: "allow_once" }],
      },
    }) + "\n");
    await vi.waitFor(() => expect(events.some((e) => e.type === "input_requested" && e.request?.requestId === "acp:perm-turn-2")).toBe(true));
    expect(sent.some((m) => m.id === "perm-turn-2")).toBe(false);

    expect(await opened.session.respondToInput?.({ requestId: "acp:perm-turn-2", optionId: "allow_turn_2" }))
      .toEqual({ status: "accepted" });
    expect(sent).toContainEqual({
      jsonrpc: "2.0",
      id: "perm-turn-2",
      result: { outcome: { outcome: "selected", optionId: "allow_turn_2" } },
    });
    await vi.waitFor(() => expect(events.some((e) => e.type === "input_resolved" && e.requestId === "acp:perm-turn-2")).toBe(true));

    stdout.write(JSON.stringify({ jsonrpc: "2.0", id: turn2Prompt.id, result: { stopReason: "end_turn" } }) + "\n");
    await vi.waitFor(() => expect(opened.session.snapshot().state).toBe("idle"));
    await opened.session.stop({ reason: "shutdown", forceAfterMs: 50 });
    await drain;
  });

  it("rejects delivery:'steer_only' when idle, runtime_busy, next_turn_queue, or safe_boundary_queue turn ends without launching ghost turns", async () => {
    const makeControlledSession = async (
      midTurnDelivery: "steer" | "safe_boundary_queue" | "next_turn_queue",
      sendBehavior: (mode: "busy" | "idle") => LaneAdmission,
    ) => {
      const sentCalls: Array<{ text: string; mode: string }> = [];
      let startCount = 0;
      const listeners = new Map<string, Array<(v: unknown) => void>>();
      const lane: RuntimeLane & { emit: (e: AdapterEvent) => void } = {
        currentSessionId: "s1",
        async start(input) {
          startCount += 1;
          sentCalls.push({ text: input.text, mode: "start" });
          return { ok: true, acceptedAs: "prompt", receipt: `stub:${startCount}` };
        },
        async send(input) {
          sentCalls.push({ text: input.text, mode: input.mode });
          return sendBehavior(input.mode);
        },
        async interrupt() { return true; },
        async stop() {},
        on(event, listener) {
          const list = listeners.get(event) ?? [];
          list.push(listener as (v: unknown) => void);
          listeners.set(event, list);
        },
        emit(event) {
          for (const l of listeners.get("runtime_event") ?? []) l(event);
        },
      };
      const sdk = createAgentDriverSdkWithRegistry({
        host: createDefaultAgentDriverHost(),
        registry: createAgentDriverRegistry<Pick<BuiltinBackendSpecs, "claude">>([{
          id: "claude",
          contractVersion: 2,
          capabilities: { ...claudeCaps, midTurnDelivery } as ClaudeCapabilities,
          createAdapter: () => ({
            id: "claude",
            instructionDelivery: { kind: "workspace_file", canonical: "AGENTS.md", aliases: [] },
            execution: { lifetime: "session", transport: { kind: "stdio_stream", protocol: "test" }, wakeStart: "immediate", terminalOwnership: "vendor_message" },
            probe: () => ({ status: "healthy" }),
            openLane: async () => lane,
          }),
        }]),
      });
      const opened = await sdk.open({
        backend: "claude",
        launch: {
          workingDirectory: makeTempDir(),
          instructions: { format: "markdown", content: "", delivery: "append_only" },
          launchId: `wt-steer-${midTurnDelivery}`,
        },
        config: { model: { kind: "default" }, provider: { kind: "default" }, mode: "default" },
      });
      expect(opened.ok).toBe(true);
      if (!opened.ok) throw new Error("open failed");
      await opened.session.start({ id: "t1", kind: "user", text: "first turn" });
      return { session: opened.session, lane, sentCalls };
    };

    // (a) steer_only after turn went idle -> rejected, zero new turn started.
    const idleCase = await makeControlledSession("steer", () => ({ ok: true, acceptedAs: "prompt", receipt: "stub:2" }));
    idleCase.lane.emit({ kind: "turn_end", sessionId: "s1", turnOwner: "stub:1", outcome: "success" });
    await vi.waitFor(() => expect(idleCase.session.snapshot().state).toBe("idle"));
    expect(await idleCase.session.send({ id: "st_idle", kind: "user", text: "too late", delivery: "steer_only" }))
      .toEqual({ status: "rejected", reason: "not_running" });
    expect(idleCase.sentCalls).toEqual([{ text: "first turn", mode: "start" }]);
    await idleCase.session.stop({ reason: "shutdown", forceAfterMs: 50 });

    // (b) steer_only when steer-capable lane returns runtime_busy -> rejected, never queued as a ghost turn.
    const busyCase = await makeControlledSession("steer", (mode) => (
      mode === "busy"
        ? { ok: false, reason: "runtime_busy", error: "busy" }
        : { ok: true, acceptedAs: "prompt", receipt: "stub:2" }
    ));
    expect(await busyCase.session.send({ id: "st_busy", kind: "user", text: "steer busy", delivery: "steer_only" }))
      .toEqual({ status: "rejected", reason: "not_running" });
    busyCase.lane.emit({ kind: "turn_end", sessionId: "s1", turnOwner: "stub:1", outcome: "success" });
    await new Promise((r) => setTimeout(r, 25));
    expect(busyCase.session.snapshot().state).toBe("idle");
    expect(busyCase.sentCalls.filter((c) => c.mode === "idle")).toHaveLength(0);
    await busyCase.session.stop({ reason: "shutdown", forceAfterMs: 50 });

    // (c) steer_only on safe_boundary_queue (like grok): buffered during tool, purged on turn_end -> zero ghost turn.
    const sbqCase = await makeControlledSession("safe_boundary_queue", () => ({ ok: true, acceptedAs: "prompt", receipt: "stub:2" }));
    sbqCase.lane.emit({ kind: "tool_call", callId: "c1", name: "shell", input: {} });
    const sbqReceipt = await sbqCase.session.send({ id: "st_sbq", kind: "user", text: "mid tool", delivery: "steer_only" });
    expect(sbqReceipt.status).toBe("queued");
    sbqCase.lane.emit({ kind: "turn_end", sessionId: "s1", turnOwner: "stub:1", outcome: "success" });
    await new Promise((r) => setTimeout(r, 25));
    expect(sbqCase.session.snapshot().state).toBe("idle");
    expect(sbqCase.sentCalls).toEqual([{ text: "first turn", mode: "start" }]);
    await sbqCase.session.stop({ reason: "shutdown", forceAfterMs: 50 });

    // (d) steer_only on next_turn_queue -> immediately rejected as unsupported.
    const ntqCase = await makeControlledSession("next_turn_queue", () => ({ ok: true, acceptedAs: "prompt", receipt: "stub:2" }));
    expect(await ntqCase.session.send({ id: "st_ntq", kind: "user", text: "nope", delivery: "steer_only" }))
      .toEqual({ status: "rejected", reason: "unsupported" });
    ntqCase.lane.emit({ kind: "turn_end", sessionId: "s1", turnOwner: "stub:1", outcome: "success" });
    await new Promise((r) => setTimeout(r, 25));
    expect(ntqCase.sentCalls).toEqual([{ text: "first turn", mode: "start" }]);
    await ntqCase.session.stop({ reason: "shutdown", forceAfterMs: 50 });
  });
});
