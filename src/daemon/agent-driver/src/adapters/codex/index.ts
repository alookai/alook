import * as fs from "fs";
import * as path from "path";
import { createLineStdoutHandler, runBoundedDiscoveryProcess, type DiscoveryProcessControl } from "../../internal/discovery-process.js";
import type {
  BackendAdapter, EncodeMessageOptions, AdapterLaunchContext, AdapterEvent, LaneInterruptInput, ProbeResult,
  RuntimeLane, RuntimeLaneOpenOptions, SpawnedProcess, SpawnedProcessHandle,
} from "../../internal/adapter.js";
import type {
  AgentDriverError,
  ModelDiscoveryError,
  RuntimeSettingsUpdate,
  RuntimeSettingsUpdateResult,
  RuntimeReasoningCatalog,
  InputReference,
} from "../../contract.js";
import { createProcessLane } from "../../controller/process-host.js";
import { prepareCliTransport } from "../../internal/cli-transport.js";
import { CodexEventNormalizer } from "./normalizer.js";
import { probeCliRuntimeAsync, resolveSpawnSpec, scrubbedProbeEnv } from "../../internal/probe.js";
import { codexAppServerArgs, resolveCodexHomeRootFromEnv } from "./home.js";
import { resolveLaunchFieldsOrDefault } from "../../internal/config.js";
import { spawnAgentProcess, supervisedProcessTimeoutMs } from "../../internal/kill-tree.js";
import { jsonRpcRequest, tryParseJsonLine } from "../../internal/utils.js";
import { scrubDriverErrorMessage } from "../../internal/errors.js";
import {
  classifyDiscoveryProcessError,
  makeModelDiscoveryError,
  MODEL_DISCOVERY_PROBE_TIMEOUT_MS,
} from "../../internal/model-discovery-error.js";
import {
  normalizeRuntimeModelId,
  RUNTIME_MODEL_CATALOG_MAX,
} from "../../internal/model-catalog.js";
import { resolveCodexCommand, type CodexBackendId } from "./command.js";
import { discoverCodexRecentContext } from "./recent-context.js";

const SETTINGS_UPDATE_TIMEOUT_MS = 5_000;
const MODEL_LIST_TIMEOUT_MS = MODEL_DISCOVERY_PROBE_TIMEOUT_MS;
const MODEL_LIST_OUTPUT_MAX_BYTES = 1024 * 1024;
const MODEL_LIST_MAX = RUNTIME_MODEL_CATALOG_MAX;
const MODEL_EFFORT_MAX = 16;
const CODEX_SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_TRACKED_THREAD_MODELS = 512;
const lastKnownThreadModel = new Map<string, string>();

function threadModelKey(codexHomeRoot: string, threadId: string): string {
  return `${codexHomeRoot}\0${threadId}`;
}

function rememberThreadModel(codexHomeRoot: string | null, threadId: string | null, model: string | undefined): void {
  if (!codexHomeRoot || !threadId || !model) return;
  const key = threadModelKey(codexHomeRoot, threadId);
  lastKnownThreadModel.delete(key);
  lastKnownThreadModel.set(key, model);
  if (lastKnownThreadModel.size > MAX_TRACKED_THREAD_MODELS) {
    const oldest = lastKnownThreadModel.keys().next().value;
    if (oldest !== undefined) lastKnownThreadModel.delete(oldest);
  }
}

function knownThreadModel(codexHomeRoot: string | null, threadId: string | undefined): string | undefined {
  return codexHomeRoot && threadId ? lastKnownThreadModel.get(threadModelKey(codexHomeRoot, threadId)) : undefined;
}

function findIncludeOnlyBracketInInlineTable(text: string, openBraceIndex: number): number {
  if (text[openBraceIndex] !== "{") return -1;
  let depth = 0;
  for (let i = openBraceIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === "'" || ch === "\"") {
      i += 1;
      while (i < text.length && text[i] !== ch) i += ch === "\"" && text[i] === "\\" ? 2 : 1;
      continue;
    }
    if (ch === "#") {
      const nl = text.indexOf("\n", i);
      if (nl === -1) return -1;
      i = nl;
      continue;
    }
    if (ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === "}") {
      depth -= 1;
      if (depth <= 0) return -1;
      continue;
    }
    if (depth === 1 && text.startsWith("include_only", i)) {
      const prev = i > openBraceIndex ? text[i - 1]! : "{";
      if (/[A-Za-z0-9_.-]/.test(prev)) continue;
      const tail = /^\s*=\s*\[/.exec(text.slice(i + "include_only".length));
      if (tail) return i + "include_only".length + tail[0].length - 1;
    }
  }
  return -1;
}

function parseTomlStringArray(text: string, openBracketIndex: number): string[] | null {
  if (text[openBracketIndex] !== "[") return null;
  const items: string[] = [];
  for (let i = openBracketIndex + 1; i < text.length; ) {
    const ch = text[i]!;
    if (/\s/.test(ch) || ch === ",") {
      i += 1;
    } else if (ch === "#") {
      const nl = text.indexOf("\n", i);
      i = nl === -1 ? text.length : nl + 1;
    } else if (ch === "]") {
      return items;
    } else if (ch === "'" || ch === "\"") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += ch === "\"" && text[j] === "\\" ? 2 : 1;
      if (j >= text.length) return null;
      try {
        items.push(ch === "\"" ? (JSON.parse(text.slice(i, j + 1)) as string) : text.slice(i + 1, j));
      } catch {
        return null;
      }
      i = j + 1;
    } else {
      return null;
    }
  }
  return null;
}

function readCodexShellEnvIncludeOnly(codexHomeRoot: string, cwd: string): string[] | null {
  let includeOnly: string[] | null = null;
  for (const filePath of new Set([path.join(codexHomeRoot, "config.toml"), path.join(cwd, ".codex", "config.toml")])) {
    let content: string;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    let section = "";
    for (let offset = 0; offset < content.length; ) {
      const nextNl = content.indexOf("\n", offset);
      const lineEnd = nextNl === -1 ? content.length : nextNl;
      const line = content.slice(offset, lineEnd);
      const trimmed = line.trim();
      const lineStart = offset;
      offset = lineEnd + 1;
      if (!trimmed || trimmed.startsWith("#")) continue;
      const header = /^(?:\[\[\s*["']?([A-Za-z0-9_.-]+)["']?\s*\]\]|\[\s*["']?([A-Za-z0-9_.-]+)["']?\s*\])\s*(?:#.*)?$/.exec(trimmed);
      if (header) {
        section = header[1] ? `[[${header[1]}]]` : header[2]!;
        continue;
      }
      let bracketOffset = -1;
      if (section === "shell_environment_policy" && /^include_only\s*=\s*\[/.test(trimmed)) {
        bracketOffset = lineStart + line.indexOf("[", line.indexOf("include_only"));
      } else if (section === "" && /^shell_environment_policy\.include_only\s*=\s*\[/.test(trimmed)) {
        bracketOffset = lineStart + line.indexOf("[", line.indexOf("include_only"));
      } else if (section === "" && /^shell_environment_policy\s*=\s*\{/.test(trimmed)) {
        bracketOffset = findIncludeOnlyBracketInInlineTable(content, lineStart + line.indexOf("{"));
      }
      if (bracketOffset === -1) continue;
      const parsed = parseTomlStringArray(content, bracketOffset);
      if (parsed !== null) includeOnly = parsed;
    }
  }
  return includeOnly && includeOnly.length > 0 ? includeOnly : null;
}

function buildCodexThreadConfig(
  injectedEnv: Record<string, string>,
  codexHomeRoot: string,
  cwd: string,
  reasoningEffort?: string,
): Record<string, unknown> | undefined {
  const config: Record<string, unknown> = {};
  if (reasoningEffort) config.model_reasoning_effort = reasoningEffort;
  const injectedKeys: string[] = [];
  for (const [key, value] of Object.entries(injectedEnv)) {
    if (!CODEX_SAFE_ENV_KEY_RE.test(key)) continue;
    config[`shell_environment_policy.set.${key}`] = value;
    injectedKeys.push(key);
  }
  if (injectedKeys.length > 0) {
    const configuredIncludeOnly = readCodexShellEnvIncludeOnly(codexHomeRoot, cwd);
    if (configuredIncludeOnly) {
      config["shell_environment_policy.include_only"] = Array.from(
        new Set([...configuredIncludeOnly, ...injectedKeys]),
      );
    }
  }
  return Object.keys(config).length > 0 ? config : undefined;
}

/** True when Codex cannot resume because the prior thread rollout is gone or locked by another writer. */
function isCodexUnresumableThreadError(message: string): boolean {
  return (
    /\bno\s+rollout\s+found\b/i.test(message) ||
    /\bmissing\s+rollout\b/i.test(message) ||
    /\brollout\b.*\b(not found|missing)\b/i.test(message) ||
    /\b(not found|missing)\b.*\brollout\b/i.test(message) ||
    /\balready\s+has\s+an\s+active\s+writer\b/i.test(message)
  );
}

export class CodexDriver<Id extends CodexBackendId = "codex-cli"> implements BackendAdapter {
  constructor(readonly id: Id = "codex-cli" as Id) {}
  readonly modelCatalogOrigin = "native_report" as const;
  readonly instructionDelivery = { kind: "workspace_file", canonical: "AGENTS.md", aliases: [] } as const;
  readonly nativeAppendPrompt = true;
  readonly execution = {
    lifetime: "session",
    transport: { kind: "stdio_rpc", protocol: "codex.app-server.v1" },
    wakeStart: "immediate",
    terminalOwnership: "transport_request",
    turnSilence: {
      nativeIdleTimeoutMs: 300_000,
      daemonGraceMs: 60_000,
      recoveryGraceMs: 60_000,
      maxRecoveryExtensions: 1,
    },
  } as const;

  private readonly eventNormalizer = new CodexEventNormalizer();
  private readonly pendingAccountReadRequestIds = new Set<number>();
  private readonly pendingInterruptRequestIds = new Set<number>();
  private requestId = 0;
  discoverRecentContext(request: Parameters<typeof discoverCodexRecentContext>[0]) {
    return discoverCodexRecentContext(request);
  }

  private codexHomeRoot: string | null = null;

  private proc: SpawnedProcess["process"] | null = null;
  /**
   * The initial user message drained into `ctx.prompt` at spawn, held until the
   * first `session_init` (thread adopted) lets us submit it as a `turn/start`.
   * Codex can't deliver it in the spawn handshake like Claude does: `turn/start`
   * needs a threadId, which only arrives in the `thread/start`|`thread/resume`
   * RESPONSE. Cleared after the one-time submit (submit-once latch). Null when
   * there is no prompt (a bare wake) — we don't start an empty turn.
   */
  private pendingInitialPrompt: string | null = null;
  private requestedSessionId?: string;
  private sentModelOnLaunch?: string;
  private pendingInitialInputs: readonly InputReference[] = [];
  private readonly pendingInputs = new Map<number, { inputs: readonly InputReference[]; steer: boolean; settled?: boolean }>();
  private readonly pendingSettingsUpdates = new Map<number, {
    resolve(result: RuntimeSettingsUpdateResult): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private nextRequestId(): number {
    return ++this.requestId;
  }

  private requestAccountQuotaSnapshot(): void {
    if (!this.proc?.stdin || this.proc.stdin.destroyed) return;
    const accountReadRequestId = this.nextRequestId();
    this.pendingAccountReadRequestIds.add(accountReadRequestId);
    this.eventNormalizer.registerAccountReadRequest(accountReadRequestId);
    this.proc.stdin.write(jsonRpcRequest(
      "account/read",
      { refreshToken: false },
      accountReadRequestId,
    ) + "\n");
  }

  private requestQuotaSnapshot(): void {
    if (!this.proc?.stdin || this.proc.stdin.destroyed) return;
    const quotaReadRequestId = this.nextRequestId();
    this.eventNormalizer.registerQuotaReadRequest(quotaReadRequestId);
    this.proc.stdin.write(jsonRpcRequest("account/rateLimits/read", {}, quotaReadRequestId) + "\n");
  }

  get codexHome(): string | null {
    return this.codexHomeRoot;
  }

  async probe(command?: string, includeModels = true): Promise<ProbeResult> {
    // probeCliRuntime spawns `--version` — a missing vendored binary (npm
    // package resolves but the aarch64 blob is absent) fails there even
    // though resolveCommandOnPath returned a JS wrapper; probing the resolved
    // command keeps runtime health tied to what can actually execute.
    const selected = resolveCodexCommand(command, {}, process.platform, this.id);
    if (!selected) return { status: "unhealthy" as const, lastError: "not_installed" };
    const result = await probeCliRuntimeAsync("codex", {}, selected);
    if (result.status !== "healthy") return result;
    if (!includeModels) return result;
    const catalog = await this.probeReasoningCatalog(selected);
    return {
      ...result,
      reasoning: catalog.reasoning,
      ...(catalog.modelDiscoveryError ? { modelDiscoveryError: catalog.modelDiscoveryError } : {}),
    };
  }

  private async probeReasoningCatalog(command?: string): Promise<{
    readonly reasoning?: RuntimeReasoningCatalog;
    readonly modelDiscoveryError?: ModelDiscoveryError;
  }> {
    const spec = resolveSpawnSpec("codex", ["app-server", "--listen", "stdio://"], command);
    let proc: SpawnedProcess["process"];
    try {
      proc = spawnAgentProcess(spec.command, spec.args, {
        cwd: process.cwd(),
        env: scrubbedProbeEnv(),
        shell: spec.shell,
      });
    } catch {
      return { modelDiscoveryError: makeModelDiscoveryError("codex_model", "spawn_error") };
    }
    type CodexCatalogResult = {
      readonly reasoning?: RuntimeReasoningCatalog;
      readonly modelDiscoveryError?: ModelDiscoveryError;
    };
    let control: DiscoveryProcessControl<CodexCatalogResult>;
    let nextId = 0;
    let initializeId = 0;
    let listId = 0;
    const models: RuntimeReasoningCatalog["models"][number][] = [];
    const seenModels = new Set<string>();
    let defaultModelId: string | undefined;
    const finish = (outcome: CodexCatalogResult) => control.finish(outcome);
    const fail = (reason: "protocol_error" | "parse_empty") =>
      finish({ modelDiscoveryError: makeModelDiscoveryError("codex_model", reason) });
    const requestModelPage = (cursor?: string) => {
      listId = ++nextId;
      control.write(jsonRpcRequest(
        "model/list",
        { limit: Math.min(MODEL_LIST_MAX - models.length, MODEL_LIST_MAX), includeHidden: false, ...(cursor ? { cursor } : {}) },
        listId,
      ) + "\n");
    };
    const consumeModel = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      const model = value as Record<string, unknown>;
      const id = normalizeRuntimeModelId(model.id);
      if (!id || seenModels.has(id)) return;
      const rawOptions = Array.isArray(model.supportedReasoningEfforts)
        ? model.supportedReasoningEfforts
        : [];
      const seenEfforts = new Set<string>();
      const supportedReasoningEfforts = rawOptions.flatMap((raw) => {
        if (!raw || typeof raw !== "object") return [];
        const option = raw as Record<string, unknown>;
        const value = typeof option.reasoningEffort === "string"
          ? option.reasoningEffort.trim()
          : "";
        if (!value || value.length > 32 || !/^[A-Za-z0-9._-]+$/.test(value) || seenEfforts.has(value)) return [];
        seenEfforts.add(value);
        const description = typeof option.description === "string"
          ? option.description.slice(0, 256)
          : undefined;
        return [{ value, ...(description ? { description } : {}) }];
      }).slice(0, MODEL_EFFORT_MAX);
      const candidateDefault = typeof model.defaultReasoningEffort === "string"
        ? model.defaultReasoningEffort
        : undefined;
      seenModels.add(id);
      if (model.isDefault === true) defaultModelId = id;
      models.push({
        id,
        supportedReasoningEfforts,
        ...(candidateDefault && supportedReasoningEfforts.some((item) => item.value === candidateDefault)
          ? { defaultReasoningEffort: candidateDefault }
          : {}),
      });
    };
    const onLine = (line: string) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }
      if (message.id === initializeId) {
        if (message.error) return fail("protocol_error");
        requestModelPage();
        return;
      }
      if (message.id !== listId) return;
      if (message.error || !message.result || typeof message.result !== "object") {
        return fail("protocol_error");
      }
      const result = message.result as Record<string, unknown>;
      if (!Array.isArray(result.data)) return fail("protocol_error");
      for (const model of result.data) {
        consumeModel(model);
        if (models.length >= MODEL_LIST_MAX) break;
      }
      const cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
      if (cursor && models.length < MODEL_LIST_MAX) return requestModelPage(cursor);
      if (models.length === 0) return fail("parse_empty");
      finish({
        reasoning: {
          updateMode: "live_next_turn",
          ...(defaultModelId ? { defaultModelId } : {}),
          models,
        },
      });
    };
    try {
      return await runBoundedDiscoveryProcess<CodexCatalogResult>({
        process: proc,
        label: "Codex",
        timeoutMs: supervisedProcessTimeoutMs(MODEL_LIST_TIMEOUT_MS),
        outputMaxBytes: MODEL_LIST_OUTPUT_MAX_BYTES,
        stderr: "ignore",
        exitEvent: "exit",
        onStdout: createLineStdoutHandler(onLine),
        onExit: () => fail("protocol_error"),
        onStart: (transport) => {
          control = transport;
          initializeId = ++nextId;
          control.write(jsonRpcRequest(
            "initialize",
            {
              clientInfo: { name: "alook-agent-driver-probe", version: "0.1.24" },
              capabilities: { experimentalApi: true },
            },
            initializeId,
          ) + "\n");
        },
      });
    } catch (error) {
      return { modelDiscoveryError: classifyDiscoveryProcessError("codex_model", error) };
    }
  }

  async openLane(ctx: AdapterLaunchContext, options?: RuntimeLaneOpenOptions): Promise<RuntimeLane> {
    return createProcessLane(this, ctx, { onRawStdoutLine: options?.onRawStdoutLine });
  }

  async spawn(ctx: AdapterLaunchContext): Promise<SpawnedProcess> {
    const override = resolveCodexCommand(resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig).command, {}, process.platform, this.id);
    if (!override) throw Object.assign(new Error(`${this.id} is not installed`), { code: "not_installed" });
    const { spawnEnv, injectedEnv } = await prepareCliTransport(ctx);

    const codexHomeRoot = resolveCodexHomeRootFromEnv(spawnEnv, { cwd: ctx.workingDirectory });
    this.codexHomeRoot = codexHomeRoot;
    this.eventNormalizer.setQuotaScopeKey(codexHomeRoot);
    const spec = resolveSpawnSpec("codex", codexAppServerArgs(spawnEnv), override);
    const proc = spawnAgentProcess(spec.command, spec.args, {
      cwd: ctx.workingDirectory,
      env: spawnEnv,
      shell: spec.shell,
    });
    this.proc = proc;
    this.pendingInterruptRequestIds.clear();
    const settleProcessEnd = (code: string, message: string): void => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.pendingInterruptRequestIds.clear();
      this.failPendingSettingsUpdates(code, message);
    };
    proc.once("exit", () => {
      settleProcessEnd(
        "settings_process_exited",
        "Codex exited before acknowledging the settings update",
      );
    });
    proc.once("error", (err) => {
      settleProcessEnd(
        "settings_process_error",
        `Codex process errored before acknowledging the settings update: ${String(err)}`,
      );
    });
    // Hold the initial user message until the thread id is adopted; `normalizeLine`
    // submits it as a `turn/start` on the first `session_init`. Empty/whitespace
    // (a bare wake with no message) → no pending prompt, so no empty turn.
    const initialPrompt = ctx.prompt?.trim() ? ctx.prompt : null;
    this.pendingInitialPrompt = initialPrompt;
    this.pendingInitialInputs = ctx.inputs ?? [];
    this.requestedSessionId = ctx.config.sessionId;

    // Async handshake: initialize, then thread/start|resume. This ONLY sets up
    // the thread — the user prompt is delivered later (see `normalizeLine`), because
    // `turn/start` needs the threadId that arrives in this call's response. (The
    // standing/system prompt is separate: it reaches Codex via the
    // core-materialized AGENTS.md, auto-read from cwd.)
    queueMicrotask(() => {
      if (ctx.abortSignal?.aborted) return;
      proc.stdin?.write(
        jsonRpcRequest(
          "initialize",
          { clientInfo: { name: "alook-agent-driver", version: "0.1.14" }, capabilities: { experimentalApi: true } },
          this.nextRequestId(),
        ) + "\n",
      );

      const f = resolveLaunchFieldsOrDefault(ctx.config.runtimeConfig);
      this.sentModelOnLaunch = undefined;
      const resuming = Boolean(ctx.config.sessionId);
      const freshParams: Record<string, unknown> = {
        cwd: ctx.workingDirectory,
        approvalPolicy: "never",
        sandbox: "danger-full-access",
        sandbox_mode: "danger-full-access",
        experimentalRawEvents: true,
      };
      const threadConfig = buildCodexThreadConfig(
        injectedEnv,
        codexHomeRoot,
        ctx.workingDirectory,
        f.reasoningEffort,
      );
      if (threadConfig) freshParams.config = threadConfig;
      if (f.fastMode) freshParams.serviceTier = "fast";
      const trimmedAppend = ctx.instructionDelivery === "append_only" ? ctx.standingPrompt.trim() : "";
      if (trimmedAppend) freshParams.developerInstructions = trimmedAppend;

      if (resuming) {
        const priorModel = knownThreadModel(codexHomeRoot, ctx.config.sessionId);
        const resumeParams: Record<string, unknown> = {
          ...freshParams,
          threadId: ctx.config.sessionId,
          excludeTurns: true,
        };
        if (f.model && priorModel !== f.model) {
          resumeParams.model = f.model;
          this.sentModelOnLaunch = f.model;
        }
        proc.stdin?.write(jsonRpcRequest("thread/resume", resumeParams, this.nextRequestId()) + "\n");
      } else {
        if (f.model) {
          freshParams.model = f.model;
          this.sentModelOnLaunch = f.model;
        }
        proc.stdin?.write(jsonRpcRequest("thread/start", freshParams, this.nextRequestId()) + "\n");
      }
      this.requestAccountQuotaSnapshot();
    });

    return { process: proc };
  }

  normalizeLine(line: string): AdapterEvent[] {
    if (this.consumeSettingsUpdateResponse(line)) return [];
    const parsed = tryParseJsonLine(line) as { id?: number; method?: string; error?: { message?: string }; result?: unknown } | null;
    if (typeof parsed?.id === "number" && this.pendingInterruptRequestIds.delete(parsed.id)) {
      if (parsed.error) {
        return [{
          kind: "error",
          scope: "operation",
          code: "codex.interrupt_rejected",
          message: parsed.error.message ?? "Codex rejected turn interrupt",
          retryable: false,
        }];
      }
      return [];
    }
    const pending = typeof parsed?.id === "number" ? this.pendingInputs.get(parsed.id) : undefined;
    if (pending && parsed) {
      if (pending.settled) return [];
      this.pendingInputs.set(parsed.id!, { inputs: [], steer: pending.steer, settled: true });
      if (pending.steer && parsed.error) return [{ kind: "input_returned", inputs: pending.inputs, evidence: "explicitly_rejected", reason: parsed.error.message ?? "Codex rejected steering", retryable: true }];
      if (!parsed.error && pending.steer) return [{ kind: "input_observed", inputs: pending.inputs, evidence: "native_ack" }];
    }
    const events = this.eventNormalizer.normalizeLine(line);
    if (typeof parsed?.id === "number" && this.pendingAccountReadRequestIds.delete(parsed.id)) this.requestQuotaSnapshot();
    if (parsed?.method === "account/updated") this.requestAccountQuotaSnapshot();
    if (this.requestedSessionId) {
      const failure = events.find((event) => event.kind === "error" && isCodexUnresumableThreadError(event.message));
      if (failure?.kind === "error") {
        this.pendingInitialPrompt = null;
        return [{ ...failure, code: "reset_required", scope: "session" }];
      }
      if (events.some((event) => event.kind === "turn_owner")) {
        this.requestedSessionId = undefined;
      }
    }
    const isRootEvent = (event: AdapterEvent): boolean =>
      !event.attribution || event.attribution.scope === "root";
    for (const event of events) {
      if (event.kind !== "session_init") continue;
      if (this.requestedSessionId && event.sessionId !== this.requestedSessionId) {
        this.pendingInitialPrompt = null;
        return [{
          kind: "error",
          code: "reset_required",
          scope: "session",
          message: "Codex did not restore the requested thread",
        }];
      }
      event.acquisition = { status: this.requestedSessionId ? "resumed" : "created", evidence: "native_api" };
    }
    let observedRootConfigModel = false;
    for (const event of events) {
      if (event.kind === "configuration_observed" && isRootEvent(event) && event.observation.model) {
        rememberThreadModel(this.codexHomeRoot, this.eventNormalizer.currentSessionId, event.observation.model);
        observedRootConfigModel = true;
      }
    }
    if (!observedRootConfigModel && this.sentModelOnLaunch) {
      for (const event of events) {
        if (event.kind === "session_init" && isRootEvent(event)) {
          rememberThreadModel(this.codexHomeRoot, event.sessionId, this.sentModelOnLaunch);
        }
      }
    }
    if (this.pendingInitialPrompt !== null && events.some((event) => event.kind === "session_init")) {
      const threadId = this.eventNormalizer.currentSessionId;
      if (threadId && this.proc?.stdin && !this.proc.stdin.destroyed) {
        this.proc.stdin.write(this.buildTurnStart(threadId, this.pendingInitialPrompt, this.pendingInitialInputs) + "\n");
        this.pendingInitialPrompt = null;
      }
    }
    return events;
  }

  updateSettings(input: RuntimeSettingsUpdate): Promise<RuntimeSettingsUpdateResult> {
    if (input.model !== undefined) return Promise.resolve({ status: "unsupported" });
    const threadId = this.eventNormalizer.currentSessionId;
    const stdin = this.proc?.stdin;
    if (!threadId || !stdin || stdin.destroyed || stdin.writableEnded || stdin.writable === false) {
      return Promise.resolve({
        status: "failed",
        error: this.settingsError(
          "process",
          "settings_thread_unavailable",
          "Codex thread is not available for a settings update",
          true,
        ),
      });
    }
    const id = this.nextRequestId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pendingSettingsUpdates.delete(id)) return;
        resolve({
          status: "failed",
          error: this.settingsError(
            "timeout",
            "settings_update_timeout",
            "Codex did not acknowledge the settings update before the deadline",
            true,
          ),
        });
      }, SETTINGS_UPDATE_TIMEOUT_MS);
      timer.unref?.();
      this.pendingSettingsUpdates.set(id, { resolve, timer });
      try {
        stdin.write(jsonRpcRequest(
          "thread/settings/update",
          { threadId, effort: input.reasoningEffort },
          id,
        ) + "\n");
      } catch (error) {
        clearTimeout(timer);
        this.pendingSettingsUpdates.delete(id);
        resolve({
          status: "failed",
          error: this.settingsError(
            "process",
            "settings_update_write_failed",
            String(error),
            true,
          ),
        });
      }
    });
  }

  private consumeSettingsUpdateResponse(line: string): boolean {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return false;
    }
    if (!value || typeof value !== "object") return false;
    const record = value as Record<string, unknown>;
    if (typeof record.id !== "number") return false;
    const pending = this.pendingSettingsUpdates.get(record.id);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingSettingsUpdates.delete(record.id);
    const error = record.error;
    if (!error || typeof error !== "object") {
      pending.resolve({ status: "acknowledged", effective: "next_turn" });
      return true;
    }
    const rpcError = error as Record<string, unknown>;
    const message = typeof rpcError.message === "string"
      ? rpcError.message
      : "Codex rejected the settings update";
    if (rpcError.code === -32601 || /method\s+not\s+found/i.test(message)) {
      pending.resolve({
        status: "unsupported",
        error: this.settingsError(
          "protocol",
          "settings_update_unsupported",
          "Codex does not support live reasoning settings updates",
          false,
        ),
      });
    } else {
      pending.resolve({
        status: "failed",
        error: this.settingsError("protocol", "settings_update_rejected", message, true),
      });
    }
    return true;
  }

  private settingsError(
    category: AgentDriverError["category"],
    code: string,
    message: string,
    retryable: boolean,
  ): AgentDriverError {
    return { category, code, message: scrubDriverErrorMessage(message), retryable };
  }

  private failPendingSettingsUpdates(code: string, message: string): void {
    for (const [id, pending] of this.pendingSettingsUpdates) {
      clearTimeout(pending.timer);
      this.pendingSettingsUpdates.delete(id);
      pending.resolve({
        status: "failed",
        error: this.settingsError("process", code, message, true),
      });
    }
  }

  get currentSessionId(): string | null {
    return this.eventNormalizer.currentSessionId;
  }

  async interrupt(_input: LaneInterruptInput, process: SpawnedProcessHandle): Promise<boolean> {
    const threadId = this.eventNormalizer.currentSessionId;
    const turnId = this.eventNormalizer.currentTurnId;
    const stdin = process.stdin;
    if (
      !threadId
      || !turnId
      || !stdin
      || stdin.destroyed
      || stdin.writableEnded
      || stdin.writable === false
    ) return false;
    const id = this.nextRequestId();
    this.pendingInterruptRequestIds.add(id);
    stdin.write(jsonRpcRequest(
      "turn/interrupt",
      { threadId, turnId },
      id,
    ) + "\n");
    return true;
  }

  /** A `turn/start` RPC — the sole encoder for starting a fresh Codex turn. */
  private buildTurnStart(threadId: string, text: string, inputs: readonly InputReference[] = []): string {
    const id = this.nextRequestId();
    this.pendingInputs.set(id, { inputs, steer: false });
    return jsonRpcRequest("turn/start", { threadId, input: [{ type: "text", text }] }, id);
  }

  /** busy → `turn/steer` against the active turn; idle → fresh `turn/start`. */
  encodeMessage(text: string, sessionId: string | null, opts?: EncodeMessageOptions): string | null {
    const threadId = sessionId ?? this.eventNormalizer.currentSessionId;
    if (!threadId) return null;
    if (opts?.mode === "idle") return this.buildTurnStart(threadId, text, opts?.inputs);
    const turnId = this.eventNormalizer.currentTurnId;
    if (!turnId) return null;
    const id = this.nextRequestId();
    this.pendingInputs.set(id, { inputs: opts?.inputs ?? [], steer: true });
    return jsonRpcRequest(
      "turn/steer",
      { threadId, expectedTurnId: turnId, input: [{ type: "text", text }] },
      id,
    );
  }

}
