import type {
  BackendAdapter, EncodeMessageOptions, AdapterLaunchContext, AdapterEvent, LaneInterruptInput, RuntimeLane,
  RuntimeLaneOpenOptions, SpawnedProcess, SpawnedProcessHandle, ProbeResult,
} from "../../internal/adapter.js";
import type { RuntimeReasoningCatalog } from "../../contract.js";
import { randomUUID } from "node:crypto";
import { createProcessLane } from "../../controller/process-host.js";
import { prepareCliTransport } from "../../internal/cli-transport.js";
import { buildClaudeProviderIsolationEnv } from "./provider-isolation.js";
import {
  buildClaudeArgs,
  CLAUDE_ROOT_BLOCKED_MESSAGE,
  CLAUDE_ROOT_NOT_ALLOWED_CODE,
  isClaudeRootBlocked,
} from "./launch.js";
import { ClaudeEventNormalizer } from "./normalizer.js";
import {
  probeCommandOutputAsync,
  probeCommandVersionAsync,
  resolveClaudeCommand,
  resolveSpawnSpec,
  SAFE_EFFORT_ARG_RE,
} from "../../internal/probe.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { spawnAgentProcess } from "../../internal/kill-tree.js";
import { ClaudeTurnProtocol } from "./turn-protocol.js";
import { discoverClaudeRecentContext } from "./recent-context.js";

const CLAUDE_SUGGESTED_MODELS = ["opus", "sonnet", "haiku"] as const;
const CLAUDE_EFFORT_OPTIONS_MAX = 16;
const EFFORT_OPTION_START_RE = /^\s*(?:-[A-Za-z],\s*)?--effort(?:\s|=|$)/;
const NEXT_OPTION_RE = /^\s+-/;

export function parseClaudeEffortOptions(
  helpOutput: string,
): readonly { readonly value: string }[] {
  const lines = helpOutput.split(/\r?\n/);
  const blockLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!EFFORT_OPTION_START_RE.test(lines[i]!)) continue;
    blockLines.push(lines[i]!);
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j]!;
      if (!next.trim() || NEXT_OPTION_RE.test(next) || /^\S/.test(next)) break;
      blockLines.push(next);
    }
    break;
  }
  if (blockLines.length === 0) return [];
  const block = blockLines.join(" ");
  const parenRe = /\(([^()]+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = parenRe.exec(block)) !== null) {
    const rawParts = match[1]!.split(",");
    if (rawParts.length < 2) continue;
    const seen = new Set<string>();
    const parsed: { value: string }[] = [];
    let valid = true;
    for (const part of rawParts) {
      const token = part.trim().toLowerCase();
      if (!token || !SAFE_EFFORT_ARG_RE.test(token)) {
        valid = false;
        break;
      }
      if (!seen.has(token)) {
        seen.add(token);
        parsed.push({ value: token });
        if (parsed.length >= CLAUDE_EFFORT_OPTIONS_MAX) break;
      }
    }
    if (valid && parsed.length >= 2) return parsed;
  }
  return [];
}

function buildClaudeModelCatalog(
  supportedReasoningEfforts: readonly { readonly value: string }[],
): RuntimeReasoningCatalog {
  return {
    updateMode: supportedReasoningEfforts.length > 0 ? "context_preserving_restart" : "unsupported",
    models: CLAUDE_SUGGESTED_MODELS.map((id) => ({
      id,
      supportedReasoningEfforts: supportedReasoningEfforts.map((option) => ({ ...option })),
    })),
  };
}

async function probeClaudeEffortOptions(
  command: string,
): Promise<readonly { readonly value: string }[]> {
  const helpResult = await probeCommandOutputAsync(command, ["--help"]);
  if (!helpResult.ok) return [];
  return parseClaudeEffortOptions(helpResult.output);
}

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
  private readonly geteuid?: () => number;
  private readonly platform: NodeJS.Platform;

  constructor(deps?: {
    readonly geteuid?: (() => number) | undefined;
    readonly platform?: NodeJS.Platform;
  }) {
    this.geteuid = deps && "geteuid" in deps
      ? deps.geteuid
      : (typeof process.geteuid === "function" ? () => process.geteuid!() : undefined);
    this.platform = deps?.platform ?? process.platform;
  }

  discoverRecentContext(request: Parameters<typeof discoverClaudeRecentContext>[0]) {
    return discoverClaudeRecentContext(request);
  }

  beginTurn(): string {
    this.pendingInterrupt = undefined;
    const receipt = this.turnProtocol.beginTurn();
    this.eventNormalizer.beginTurn();
    return receipt;
  }

  async probe(
    command?: string,
    includeModels = true,
    options?: { readonly env?: Readonly<Record<string, string | undefined>> },
  ): Promise<ProbeResult> {
    const resolvedCommand = command?.trim()
      || (options?.env ? resolveClaudeCommand({ env: options.env as NodeJS.ProcessEnv }) : resolveClaudeCommand());
    if (!resolvedCommand) return { status: "unhealthy", lastError: "not_on_path" };
    const versionResult = options?.env
      ? await probeCommandVersionAsync(resolvedCommand, [], { baseEnv: options.env as NodeJS.ProcessEnv })
      : await probeCommandVersionAsync(resolvedCommand);
    if (!versionResult.ok) {
      return {
        status: "unhealthy",
        lastError: versionResult.error,
        ...(versionResult.detail ? { lastErrorDetail: versionResult.detail } : {}),
      };
    }
    if (isClaudeRootBlocked(options?.env ?? process.env, this.geteuid, this.platform)) {
      return {
        status: "unhealthy",
        version: versionResult.version,
        lastError: CLAUDE_ROOT_NOT_ALLOWED_CODE,
        lastErrorDetail: CLAUDE_ROOT_BLOCKED_MESSAGE,
      };
    }
    const base: ProbeResult = { status: "healthy", version: versionResult.version };
    if (!includeModels) return base;
    const efforts = await probeClaudeEffortOptions(resolvedCommand);
    return { ...base, reasoning: buildClaudeModelCatalog(efforts) };
  }

  async openLane(ctx: AdapterLaunchContext, options?: RuntimeLaneOpenOptions): Promise<RuntimeLane> {
    return createProcessLane(this, ctx, { onRawStdoutLine: options?.onRawStdoutLine });
  }

  async spawn(ctx: AdapterLaunchContext): Promise<SpawnedProcess> {
    this.requestedSessionId = ctx.config.sessionId;
    // The core materializes AGENTS.md (+ CLAUDE.md symlink) before opening the
    // lane; Claude Code auto-reads CLAUDE.md from cwd, so no CLI flag is needed.
    const { spawnEnv } = await prepareCliTransport(ctx, buildClaudeProviderIsolationEnv(ctx));
    if (isClaudeRootBlocked(spawnEnv, this.geteuid, this.platform)) {
      throw Object.assign(new Error(CLAUDE_ROOT_BLOCKED_MESSAGE), {
        code: CLAUDE_ROOT_NOT_ALLOWED_CODE,
      });
    }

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
