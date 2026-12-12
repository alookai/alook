import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAgentDriverSdkWithRegistry } from "../sdk.js";
import { createAgentDriverRegistry } from "../registry.js";
import { createDefaultAgentDriverHost } from "../host/default-host.js";
import type { AdapterEvent, AdapterLaunchContext, BackendAdapter, LaneAdmission, RuntimeLane, RuntimeLaneEventMap } from "../internal/adapter.js";
import { prepareCliTransport } from "../internal/cli-transport.js";
import type { BuiltinBackendSpecs, ClaudeCapabilities, ClaudeConfig } from "../contract.js";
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
});
