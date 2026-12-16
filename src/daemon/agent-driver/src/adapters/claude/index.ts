import type {
  BackendAdapter, EncodeMessageOptions, AdapterLaunchContext, AdapterEvent, LaneInterruptInput, RuntimeLane,
  RuntimeLaneOpenOptions, SpawnedProcess, SpawnedProcessHandle, ProbeResult,
} from "../../internal/adapter.js";
import { randomUUID } from "node:crypto";
import { createProcessLane } from "../../controller/process-host.js";
import { prepareCliTransport } from "../../internal/cli-transport.js";
import { buildClaudeProviderIsolationEnv } from "./provider-isolation.js";
import { buildClaudeArgs } from "./launch.js";
import { ClaudeEventNormalizer } from "./normalizer.js";
import { assertSafeWindowsShellArgs, probeClaude, probeCommandVersion, resolveSpawnSpec, resolveClaudeCommand } from "../../internal/probe.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { spawnAgentProcess } from "../../internal/kill-tree.js";
import { ClaudeTurnProtocol } from "./turn-protocol.js";
import { discoverClaudeRecentContext } from "./recent-context.js";

const CLAUDE_MODEL_CATALOG = {
  updateMode: "unsupported" as const,
  models: ["opus", "sonnet", "haiku"].map((id) => ({
    id,
    supportedReasoningEfforts: [],
  })),
};

export class ClaudeDriver implements BackendAdapter {
  private requestedSessionId?: string;
  readonly id = "claude";
  readonly modelCatalogOrigin = "adapter_suggestions" as const;
  readonly instructionDelivery = { kind: "workspace_file", canonical: "AGENTS.md", aliases: ["CLAUDE.md"] } as const;
  readonly nativeAppendPrompt = true;
  readonly execution = {
    lifetime: "session",
    transport: { kind: "stdio_stream", protocol: "claude.stream-json.v1" },
    wakeStart: "immediate",
    terminalOwnership: "vendor_message",
  } as const;

  private readonly turnProtocol = new ClaudeTurnProtocol();
  private readonly eventNormalizer = new ClaudeEventNormalizer(this.turnProtocol);
  private pendingInterrupt?: { input: LaneInterruptInput; process: SpawnedProcessHandle };

  discoverRecentContext(request: Parameters<typeof discoverClaudeRecentContext>[0]) {
    return discoverClaudeRecentContext(request);
  }

  beginTurn(): string {
    this.pendingInterrupt = undefined;
    const receipt = this.turnProtocol.beginTurn();
    this.eventNormalizer.beginTurn();
    return receipt;
  }

  probe(command?: string, includeModels = true): ProbeResult {
    const explicit = command?.trim();
    const base: ProbeResult = explicit
      ? (() => {
          const result = probeCommandVersion(explicit);
          return result.ok
            ? { status: "healthy", version: result.version }
            : { status: "unhealthy", lastError: result.error };
        })()
      : probeClaude();
    return base.status === "healthy" && includeModels
      ? { ...base, reasoning: CLAUDE_MODEL_CATALOG }
      : base;
  }

  async openLane(ctx: AdapterLaunchContext, options?: RuntimeLaneOpenOptions): Promise<RuntimeLane> {
    return createProcessLane(this, ctx, { onRawStdoutLine: options?.onRawStdoutLine });
  }

  async spawn(ctx: AdapterLaunchContext): Promise<SpawnedProcess> {
    this.requestedSessionId = ctx.config.sessionId;
    // The core materializes AGENTS.md (+ CLAUDE.md symlink) before opening the
    // lane; Claude Code auto-reads CLAUDE.md from cwd, so no CLI flag is needed.
    const { spawnEnv } = await prepareCliTransport(ctx, buildClaudeProviderIsolationEnv(ctx));

    // Let Claude detect it is NOT nested in another Claude Code session.
    delete spawnEnv.CLAUDECODE;

    // Claude has an extra bespoke discovery step (macOS `.app` bundle
    // fallback via `resolveClaudeCommand`) that no other driver needs, but
    // the spawn spec itself is the same as everyone else's. `runtimeConfig.command`
    // wins over the discovered path when set (uniform across drivers).
    //
    // The discovery probe stays lazy: `resolveClaudeCommand` shells out to
    // `which`/`where` (up to PROBE_TIMEOUT_MS), so when the user pinned an
    // explicit `command` we must not pay for — or block on — a lookup whose
    // result `resolveSpawnSpec` would immediately discard.
    //
    // Both branches feed the chosen path through `resolveSpawnSpec`'s override
    // slot, whose "already looks like a path → don't re-resolve" rule keeps us
    // from PATH-probing a path `resolveClaudeCommand` just resolved.
    const override = resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig).command?.trim();
    const claudeCommand = override || resolveClaudeCommand() || "claude";
    const probeSpec = resolveSpawnSpec("claude", [], claudeCommand);
    const appendPrompt = ctx.instructionDelivery === "append_only" ? ctx.standingPrompt.trim() : "";
    // Never pass raw multiline append prompts through cmd.exe (`shell: true` on Windows `.cmd` shims);
    // fall back to JSON stdin `<alook_context>` framing on fresh sessions instead.
    const useArgvAppend = Boolean(appendPrompt && !probeSpec.shell);
    const args = [...probeSpec.args, ...buildClaudeArgs(ctx.config, useArgvAppend ? appendPrompt : undefined)];
    if (probeSpec.shell) {
      assertSafeWindowsShellArgs(probeSpec.command, args);
    }
    const proc = spawnAgentProcess(probeSpec.command, args, {
      cwd: ctx.workingDirectory,
      env: spawnEnv,
      shell: probeSpec.shell,
    });

    const promptText = appendPrompt && !useArgvAppend && !ctx.config.sessionId
      ? `<alook_context>\n${appendPrompt}\n</alook_context>\n\n${ctx.prompt}`
      : ctx.prompt;
    const stdinMsg = JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: promptText }] },
      uuid: this.turnProtocol.rootInputUuid(ctx.inputs),
      ...(ctx.config.sessionId ? { session_id: ctx.config.sessionId } : {}),
    });
    proc.stdin?.write(stdinMsg + "\n");

    return { process: proc };
  }

  normalizeLine(line: string): AdapterEvent[] {
    const events = this.eventNormalizer.normalizeLine(line);
    for (const event of events) {
      if (event.kind === "session_init") event.acquisition = { status: this.requestedSessionId ? "resumed" : "created", evidence: "native_protocol" };
    }
    this.flushPendingInterrupt();
    return events;
  }

  get currentSessionId(): string | null {
    return this.eventNormalizer.currentSessionId;
  }

  async interrupt(input: LaneInterruptInput, process: SpawnedProcessHandle): Promise<boolean> {
    const stdin = process.stdin;
    if (
      !this.turnProtocol.hasActiveTurn()
      || !stdin
      || stdin.destroyed
      || stdin.writableEnded
      || stdin.writable === false
    ) return false;
    this.turnProtocol.noteInterruptRequested();
    if (!this.turnProtocol.acceptsTurnWork()) {
      this.pendingInterrupt ??= { input, process };
      return true;
    }
    this.writeInterrupt(input, process);
    return true;
  }

  private writeInterrupt(input: LaneInterruptInput, process: SpawnedProcessHandle): void {
    process.stdin!.write(JSON.stringify({
      type: "control_request",
      request_id: input.requestId ?? randomUUID(),
      request: { subtype: "interrupt" },
    }) + "\n");
  }

  private flushPendingInterrupt(): void {
    const pending = this.pendingInterrupt;
    if (!pending || !this.turnProtocol.acceptsTurnWork()) return;
    this.pendingInterrupt = undefined;
    const stdin = pending.process.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded || stdin.writable === false) return;
    try {
      this.writeInterrupt(pending.input, pending.process);
    } catch {
      // A concurrent process error/exit owns failure settlement.
    }
  }

  encodeMessage(text: string, sessionId: string | null, opts?: EncodeMessageOptions): string {
    const uuid = opts?.mode === "idle"
      ? this.turnProtocol.rootInputUuid(opts?.inputs)
      : this.turnProtocol.steeringInputUuid(opts?.inputs);
    return JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "text", text }] },
      uuid,
      ...(opts?.mode === "busy" ? { priority: "now" } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
    });
  }

}
