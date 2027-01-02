import type { SdkWorkerInit, SdkWorkerSession, SdkWorkerEvent } from "../../internal/sdk-worker-api.js";
import type { LaneSendInput, ProbeResult } from "../../internal/adapter.js";

export async function copilotWorker(init: SdkWorkerInit, emit: (event: SdkWorkerEvent) => void): Promise<SdkWorkerSession | ProbeResult> {
  const load = new Function("specifier", "return import(specifier)") as (specifier: string) => Promise<any>;
  const sdk = await load(init.moduleUrl);
  if (typeof sdk.CopilotClient !== "function" || typeof sdk.RuntimeConnection?.forStdio !== "function") {
    throw Object.assign(new Error("Copilot SDK lacks its owned stdio connection contract"), { code: "incompatible_configuration" });
  }
  const client = new sdk.CopilotClient({
    connection: sdk.RuntimeConnection.forStdio({ ...(init.config.command ? { path: init.config.command } : {}) }),
    workingDirectory: init.cwd,
  });
  let session: any;
  let closed = false;
  let connectionFailed = false;
  let livenessTimer: ReturnType<typeof setInterval> | undefined;
  const cleanups: Array<() => void> = [];
  type Root = { owner: string; inFlight: number; pending: Set<string>; observed: Set<string>; inputs: Map<string, NonNullable<LaneSendInput["inputs"]>>; refusals: Map<string, { message: string; evidence: "explicitly_rejected" | "unknown" }>; rootInputId?: string; idle: boolean; failed: boolean; aborted: boolean };
  let active: Root | undefined;
  const tools = new Map<string, string>();
  const clearMonitor = () => {
    if (livenessTimer) {
      clearInterval(livenessTimer);
      livenessTimer = undefined;
    }
    for (const cleanup of cleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        // Best-effort monitor teardown must never block session/client cleanup.
      }
    }
  };
  const reportConnectionClosed = (detail?: unknown) => {
    if (closed || connectionFailed) return;
    connectionFailed = true;
    clearMonitor();
    const message = detail instanceof Error
      ? detail.message
      : typeof detail === "string" && detail.trim()
        ? detail
        : "Copilot client connection closed unexpectedly";
    emit({ kind: "worker_error", code: "copilot_connection_closed", message });
  };
  const addCleanup = (sub: unknown, fallback?: () => void) => {
    if (typeof sub === "function") cleanups.push(sub as () => void);
    else if (
      sub !== client
      && sub !== client.connection
      && typeof (sub as { dispose?: () => void } | null)?.dispose === "function"
    ) {
      cleanups.push(() => (sub as { dispose: () => void }).dispose());
    } else if (fallback) {
      cleanups.push(fallback);
    }
  };
  const monitorConnection = () => {
    const conn = client.connection;
    if (typeof conn?.onClose === "function") {
      addCleanup(conn.onClose(() => reportConnectionClosed()));
    }
    if (typeof conn?.onError === "function") {
      addCleanup(conn.onError((arg: unknown) => reportConnectionClosed(Array.isArray(arg) ? arg[0] : arg)));
    }
    if (typeof client.on === "function" && client.on.length >= 2) {
      const onClosed = (arg?: unknown) => reportConnectionClosed(arg);
      const onState = (state: unknown) => {
        if (state === "disconnected" || state === "error") {
          reportConnectionClosed(`Copilot client entered ${state} state`);
        }
      };
      for (const [ev, fn] of [
        ["close", onClosed],
        ["disconnect", onClosed],
        ["error", onClosed],
        ["stateChange", onState],
      ] as const) {
        try {
          addCleanup(
            client.on(ev, fn),
            typeof client.off === "function" ? () => client.off(ev, fn) : undefined,
          );
        } catch {
          // Ignore unrecognized speculative event names; fall back to connection/getState().
        }
      }
    }
    if (typeof client.getState === "function") {
      livenessTimer = setInterval(() => {
        let state: unknown;
        try {
          state = client.getState();
        } catch {
          return;
        }
        if (state === "disconnected" || state === "error") {
          reportConnectionClosed(`Copilot client entered ${state} state`);
        }
      }, 250);
      livenessTimer.unref?.();
    }
  };
  const close = async () => {
    if (closed) return;
    closed = true;
    clearMonitor();
    try { if (active && session) await session.abort(); }
    finally { try { await session?.disconnect(); } finally { await client.stop(); } }
  };
  try {
    await client.start();
    if (init.probe) {
      if (!init.probe.includeModels) { await close(); return { status: "healthy" }; }
      const models = await client.listModels();
      await close();
      return { status: "healthy", reasoning: { updateMode: "unsupported", models: models.filter((model: any) => typeof model.id === "string").slice(0, 1024).map((model: any) => ({
        id: model.id, displayName: model.name,
        supportedReasoningEfforts: (model.supportedReasoningEfforts ?? []).map((value: string) => ({ value })),
        ...(model.defaultReasoningEffort ? { defaultReasoningEffort: model.defaultReasoningEffort } : {}),
      })) } };
    }
    const config = {
      workingDirectory: init.cwd, streaming: true, onPermissionRequest: sdk.approveAll,
      ...(init.instructions ? { systemMessage: { mode: "append", content: init.instructions } } : {}),
      ...(init.config.model ? { model: init.config.model } : {}),
      ...(init.config.reasoningEffort ? { reasoningEffort: init.config.reasoningEffort } : {}),
    };
    session = init.sessionId
      ? await client.resumeSession(init.sessionId, { ...config, allowTranscriptRecovery: false, continuePendingWork: true })
      : await client.createSession({ ...config, trustWorkingDirectory: "session" });
    if (typeof session.sessionId !== "string" || (init.sessionId && session.sessionId !== init.sessionId)) {
      throw Object.assign(new Error("Copilot did not restore the requested session"), { code: "reset_required" });
    }
    if (typeof session.send !== "function" || typeof session.on !== "function") throw new Error("Copilot SDK lacks persistent input observations");
    monitorConnection();
  } catch (error) {
    await close();
    if (init.sessionId && /(?:session|conversation|history).*(?:not found|missing|unknown)|(?:not found|missing|unknown).*(?:session|conversation|history)/i.test(String(error))) {
      throw Object.assign(new Error("Copilot session history is missing"), { code: "reset_required" });
    }
    throw error;
  }
  const finish = (root: Root) => {
    if (closed || active !== root || root.inFlight || !root.idle) return;
    if (!root.failed && !root.aborted && !root.observed.size && !root.refusals.size) return;
    if (root.pending.size > 0) {
      for (const id of root.pending) {
        const inputs = root.inputs.get(id);
        if (inputs) {
          emit({
            kind: "input_returned",
            inputs,
            evidence: "unknown",
            reason: "Copilot ended before confirming input delivery",
            retryable: !root.failed && !root.aborted,
          });
        }
      }
      root.pending.clear();
    }
    active = undefined;
    for (const [callId, name] of tools) emit({ kind: "tool_output", callId, name });
    tools.clear();
    emit({ kind: "turn_end", sessionId: session.sessionId, turnOwner: root.owner, outcome: root.aborted ? "interrupted" : root.failed ? "failed" : "success" });
  };
  const refuseInput = (root: Root, id: string, message: string, evidence: "explicitly_rejected" | "unknown" = "explicitly_rejected") => {
    root.refusals.set(id, { message, evidence });
    root.pending.delete(id);
    const inputs = root.inputs.get(id);
    if (!inputs) return;
    root.inputs.delete(id);
    if (id === root.rootInputId) root.failed = true;
    emit({ kind: "input_returned", inputs, evidence, reason: message, retryable: false });
  };
  session.on((event: any) => {
    const root = active;
    if (closed || !root) return;
    const model = event.data?.model;
    if (event.type === "assistant.usage" && typeof model === "string") emit({
      kind: "model_observed", observation: { model, source: "response", ...(typeof event.data.responseId === "string" ? { responseId: event.data.responseId } : {}) },
      ...(event.agentId || event.data?.agentId || event.data?.parentToolCallId ? { attribution: { scope: "child", agentId: event.agentId ?? event.data.agentId, parentCallId: event.data.parentToolCallId } as const } : {}),
    });
    if (event.agentId || event.data?.agentId || event.data?.parentToolCallId) {
      emit({ kind: "internal_progress", source: "copilot", itemType: event.type, attribution: { scope: "child", agentId: event.agentId ?? event.data?.agentId, parentCallId: event.data?.parentToolCallId } });
      return;
    }
    const data = event.data ?? {};
    if (event.type === "session.model_change" && typeof data.newModel === "string") emit({ kind: "configuration_observed", observation: { evidence: "observed", effective: "current", model: data.newModel, ...(typeof data.reasoningEffort === "string" || data.reasoningEffort === null ? { reasoningEffort: data.reasoningEffort } : {}) } });
    if (event.type === "user.message" && typeof data.messageId === "string") {
      root.observed.add(data.messageId);
      root.pending.delete(data.messageId);
      const inputs = root.inputs.get(data.messageId);
      if (inputs) emit({ kind: "input_observed", inputs, evidence: "user_message" });
    } else if (event.type === "assistant.message_delta" && typeof data.deltaContent === "string") emit({ kind: "assistant_message_delta", text: data.deltaContent });
    else if (event.type === "assistant.reasoning_delta" && typeof data.deltaContent === "string") emit({ kind: "assistant_reasoning_delta", text: data.deltaContent });
    else if (event.type === "tool.execution_start" && typeof data.toolCallId === "string") {
      const name = data.toolName ?? "unknown_tool";
      tools.set(data.toolCallId, name);
      emit({ kind: "tool_call", callId: data.toolCallId, name, input: data.arguments ?? {} });
    } else if (event.type === "tool.execution_complete" && tools.has(data.toolCallId)) {
      emit({ kind: "tool_output", callId: data.toolCallId, name: tools.get(data.toolCallId)!, outcome: data.success === true ? "success" : data.success === false ? "failed" : "unknown", output: data.result });
      tools.delete(data.toolCallId);
    } else if (event.type === "session.warning" && data.warningType === "policy_blocked" && typeof data.originatingMessageId === "string") {
      refuseInput(root, data.originatingMessageId, data.message ?? "Copilot policy blocked an input");
    } else if (event.type === "session.error" && data.eligibleForAutoSwitch === true) {
      emit({ kind: "runtime_diagnostic", severity: "warning", source: "copilot", message: data.message ?? "Copilot is switching models after a rate limit" });
    } else if (event.type === "session.error" && typeof data.originatingMessageId === "string") {
      refuseInput(root, data.originatingMessageId, data.message ?? "Copilot reported an input error", "unknown");
    } else if (event.type === "session.error") {
      root.failed = true;
      emit({ kind: "error", code: "copilot_run_failed", message: data.message ?? "Copilot reported an execution error" });
    } else if (event.type === "assistant.turn_start" && typeof data.turnId === "string") emit({ kind: "turn_owner", receipt: root.owner, nativeTurnId: data.turnId });
    else if (event.type === "session.idle" && data.mode !== "autopilot") {
      root.aborted ||= data.aborted === true;
      if (root.observed.size > 0 || root.failed || root.aborted || root.refusals.size > 0) {
        root.idle = true;
      }
    } else if (event.type === "assistant.usage") {
      const metric = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
      const cacheRead = metric(data.cacheReadTokens);
      const cacheWrite = metric(data.cacheWriteTokens);
      emit({ kind: "telemetry", name: "token_usage", source: "copilot_assistant_usage", usage: {
        input: metric(data.inputTokens),
        output: metric(data.outputTokens),
        cache: cacheRead !== null && cacheWrite !== null ? cacheRead + cacheWrite : null,
        ...(cacheRead !== null && cacheWrite !== null ? { cacheRead, cacheWrite } : {}),
      } });
    }
    finish(root);
  });
  return {
    sessionId: session.sessionId,
    acquisition: { status: init.sessionId ? "resumed" : "created", evidence: "native_api" },
    async send(input: LaneSendInput) {
      if (closed) return { ok: false, reason: "closed" };
      if ((input.mode === "idle" && active) || (input.mode === "busy" && (!active || active.idle))) {
        return { ok: false, reason: "runtime_busy" };
      }
      const root: Root = active ?? { owner: input.terminalOwner!, inFlight: 0, pending: new Set(), observed: new Set(), inputs: new Map(), refusals: new Map(), idle: false, failed: false, aborted: false };
      if (!root.owner) return { ok: false, reason: "missing_terminal_owner" };
      active = root;
      root.inFlight++;
      if (input.mode === "idle") root.idle = false;
      try {
        const id = await session.send({ prompt: input.text, mode: input.mode === "busy" ? "immediate" : "enqueue" });
        if (typeof id !== "string" || !id) throw new Error("Copilot did not return a native input identity");
        if (input.mode === "idle") root.rootInputId = id;
        root.inputs.set(id, input.inputs ?? []);
        if (root.refusals.has(id)) {
          const refusal = root.refusals.get(id)!;
          refuseInput(root, id, refusal.message, refusal.evidence);
        }
        else if (root.observed.has(id)) emit({ kind: "input_observed", inputs: input.inputs ?? [], evidence: "user_message" });
        else root.pending.add(id);
        return { ok: true, acceptedAs: input.mode === "busy" ? "steer" : "prompt", receipt: root.owner };
      } catch (error) {
        if (input.mode === "busy") {
          return {
            ok: false,
            reason: "runtime_busy",
            error: error instanceof Error ? error.message : String(error),
          };
        }
        if (active === root) active = undefined;
        throw error;
      } finally { root.inFlight--; finish(root); }
    },
    async interrupt() { if (!active) return false; active.aborted = true; await session.abort(); return true; },
    close,
  };
}
