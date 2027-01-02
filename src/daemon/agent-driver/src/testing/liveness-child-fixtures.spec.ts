import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import type {
  AgentEvent,
  BackendCapabilities,
  BuiltinBackendId,
  BuiltinBackendSpecs,
  ConfigOf,
} from "../contract.js";
import type { AdapterLaunchContext, BackendAdapter } from "../internal/adapter.js";
import { killProcessTree, spawnAgentProcess } from "../internal/kill-tree.js";
import { createBuiltinAgentDriverRegistry } from "../registry.js";
import { createAgentDriverSdkWithRegistry } from "../sdk.js";
import { AgyAcpLane } from "../adapters/agy/acp-lane.js";
import { AgyDriver } from "../adapters/agy/index.js";
import { OpenCodeDriver } from "../adapters/opencode/index.js";
import { OpenCodeV2ServiceLane } from "../adapters/opencode/v2-service-lane.js";
import { createFakeAgentDriverHost } from "./fake-host.js";

const WAIT_OPTS = { timeout: 15_000 };
export const waitFor = <T>(fn: () => T) => vi.waitFor(fn, WAIT_OPTS);

export function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function createTempDirTracker() {
  const dirs: string[] = [];
  return {
    make(prefix: string): string {
      const dir = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(dir);
      return dir;
    },
    cleanup(): void {
      for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      }
    },
  };
}

export async function openRealSession<Id extends BuiltinBackendId>(
  backend: Id,
  config: ConfigOf<BuiltinBackendSpecs, Id>,
  workingDirectory: string,
  options: {
    adapterOverride?: BackendAdapter<Id, ConfigOf<BuiltinBackendSpecs, Id>>;
    capabilitiesOverride?: BackendCapabilities;
    collectEvents?: boolean;
  } = {},
) {
  const registry = createBuiltinAgentDriverRegistry();
  const registration = registry.get(backend);
  const capabilities = options.capabilitiesOverride ?? (registration.capabilities as BackendCapabilities);
  const customRegistry = options.adapterOverride || options.capabilitiesOverride
    ? {
        backendIds: [backend] as readonly Id[],
        get: () => ({
          ...registration,
          capabilities,
          createAdapter: () => options.adapterOverride ?? registration.createAdapter(),
        }),
      }
    : registry;
  const sdk = createAgentDriverSdkWithRegistry({
    host: createFakeAgentDriverHost(),
    registry: customRegistry as typeof registry,
  });
  const opened = await sdk.open({
    backend,
    config,
    launch: {
      workingDirectory,
      instructions: { format: "markdown", content: "liveness instructions" },
      launchId: `liveness-${backend}`,
    },
  });
  if (!opened.ok) throw new Error(`Failed to open ${backend}: ${opened.error.message}`);
  const events: AgentEvent<BuiltinBackendSpecs, Id>[] = [];
  const collecting = options.collectEvents === false
    ? Promise.resolve()
    : (async () => {
        for await (const event of opened.session.events) events.push(event);
      })();
  return { session: opened.session, capabilities, events, collecting };
}

export function completedTurns(events: readonly unknown[]): Array<Record<string, unknown>> {
  return (events as Array<Record<string, unknown>>).filter((event) => event.type === "turn_completed");
}

export function assistantTexts(events: readonly unknown[]): string[] {
  return (events as Array<Record<string, unknown>>)
    .filter((event) => event.type === "assistant_message_completed")
    .map((event) => String(event.text ?? ""));
}

export function createAgyRealDriver(activityPollMs = 10): AgyDriver {
  const driver = new AgyDriver();
  vi.spyOn(driver, "openLane").mockImplementation(async (ctx, opts) => new AgyAcpLane(driver, ctx, {
    onRawStdoutLine: opts?.onRawStdoutLine,
    activityPollMs,
  }));
  return driver;
}

export async function startOpenCodeHarness(dir: string, collectEvents = true) {
  const sleeperProc = spawnAgentProcess(
    process.execPath,
    ["-e", "setInterval(() => {}, 60_000)"],
    { cwd: dir },
  );
  let server: RealOpenCodeServer | undefined;
  let opened: Awaited<ReturnType<typeof openRealSession<"opencode">>>;
  try {
    server = await startRealOpenCodeServer(sleeperProc.pid ?? process.pid);
    vi.spyOn(OpenCodeDriver.prototype, "openLane").mockImplementation(
      async (ctx: AdapterLaunchContext) => new OpenCodeV2ServiceLane(
        { spawnService: async () => ({ process: sleeperProc }) },
        ctx,
        { allocatePort: async () => server!.port, activePollMs: 10, reconnectDelayMs: 10 },
      ),
    );
    opened = await openRealSession("opencode", { model: { kind: "default" } }, dir, { collectEvents });
  } catch (error) {
    await server?.close().catch(() => {});
    if (sleeperProc.pid) await killProcessTree(sleeperProc.pid, { graceMs: 100 }).catch(() => {});
    throw error;
  }
  const cleanup = async () => {
    await server?.close();
    if (sleeperProc.pid && sleeperProc.exitCode === null) {
      await killProcessTree(sleeperProc.pid, { graceMs: 100 }).catch(() => {});
    }
  };
  return { ...opened, server: server!, cleanup };
}

function writeExecutableNodeScript(dir: string, name: string, bodyLines: readonly string[]): string {
  const scriptPath = join(dir, `${name}.mjs`);
  const content = bodyLines.join("\n") + "\n";
  if (process.platform === "win32") {
    writeFileSync(scriptPath, content, "utf8");
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  writeFileSync(scriptPath, `#!${process.execPath}\n${content}`, "utf8");
  chmodSync(scriptPath, 0o700);
  return scriptPath;
}

export function appendControl(dir: string, command: Record<string, unknown>): void {
  appendFileSync(join(dir, "control.ndjson"), `${JSON.stringify(command)}\n`, "utf8");
}

export function readNdjson<T = Record<string, unknown>>(filePath: string): T[] {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as T);
}

function controlPollPreamble(dirExpr: string, includeReadline = false): readonly string[] {
  return [
    'import { appendFileSync, existsSync, readFileSync, unlinkSync } from "node:fs";',
    'import { join } from "node:path";',
    ...(includeReadline ? ['import { createInterface } from "node:readline";'] : []),
    `const dir = ${dirExpr};`,
    'const controlFile = join(dir, "control.ndjson");',
    'let controlOffset = 0;',
    'function pollControls(handler) {',
    '  const timer = setInterval(() => {',
    '    if (!existsSync(controlFile)) return;',
    '    const raw = readFileSync(controlFile, "utf8");',
    '    if (raw.length <= controlOffset) return;',
    '    const chunk = raw.slice(controlOffset);',
    '    const lastNl = chunk.lastIndexOf("\\n");',
    '    if (lastNl < 0) return;',
    '    controlOffset += lastNl + 1;',
    '    for (const line of chunk.slice(0, lastNl).split("\\n")) {',
    '      if (line.trim()) handler(JSON.parse(line));',
    '    }',
    '  }, 10);',
    '  timer.unref?.();',
    '  return timer;',
    '}',
  ];
}

export function writeAcpCliFixture(dir: string, backend: "agy" | "cursor" | "devin" | "grok"): string {
  const sessionId = `${backend}-real-s1`;
  const lines: string[] = [
    ...controlPollPreamble("process.env.ALOOK_FIXTURE_DIR || process.cwd()", true),
    `const backend = ${JSON.stringify(backend)};`,
    `const sessionId = ${JSON.stringify(sessionId)};`,
    'const prompts = [];',
    'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'const reply = (id, result) => write({ jsonrpc: "2.0", id, result });',
    'const emitUpdate = (update) => {',
    '  write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });',
    '};',
    'function completePromptEntry(entry, stopReason = "end_turn") {',
    '  if (!entry || entry.done) return;',
    '  entry.done = true;',
    '  emitUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply:" + entry.text } });',
    '  reply(entry.id, { stopReason });',
    '}',
    'pollControls((cmd) => {',
    '  if (cmd.cmd === "complete_all") {',
    '    for (const entry of prompts) completePromptEntry(entry, cmd.stopReason || "end_turn");',
    '  } else if (cmd.cmd === "complete_index") {',
    '    completePromptEntry(prompts[cmd.index], cmd.stopReason || "end_turn");',
    '  } else if (cmd.cmd === "fail_index") {',
    '    const entry = prompts[cmd.index];',
    '    if (entry && !entry.done) {',
    '      entry.done = true;',
    '      write({ jsonrpc: "2.0", id: entry.id, error: { code: cmd.code, message: cmd.message } });',
    '    }',
    '  } else if (cmd.cmd === "update") {',
    '    emitUpdate(cmd.update);',
    '  }',
    '});',
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'rl.on("line", (line) => {',
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    reply(msg.id, {',
    '      protocolVersion: 1,',
    '      agentInfo: { name: "Antigravity ACP Server", version: "1.5.17" },',
    '      agentCapabilities: {',
    '        loadSession: true,',
    '        ...(backend === "agy" ? { sessionCapabilities: { resume: {}, list: {} } } : {}),',
    '      },',
    '      authMethods: [{ id: backend === "grok" ? "cached_token" : "cursor_login" }],',
    '      ...(backend === "grok" ? {',
    '        _meta: {',
    '          modelState: {',
    '            currentModelId: "grok-4.6",',
    '            availableModels: [{ modelId: "grok-4.6", name: "Grok 4.6" }],',
    '          },',
    '        },',
    '      } : {}),',
    '    });',
    '  } else if (msg.method === "authenticate" || msg.method === "session/close") {',
    '    reply(msg.id, {});',
    '  } else if (msg.method === "_x.ai/billing") {',
    '    reply(msg.id, { config: { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY", creditUsagePercent: 0 } } });',
    '  } else if (msg.method === "session/new") {',
    '    reply(msg.id, { sessionId, configOptions: [] });',
    '  } else if (msg.method === "session/prompt") {',
    '    const text = msg.params?.prompt?.[0]?.text ?? "";',
    '    prompts.push({ id: msg.id, text, done: false });',
    '    appendFileSync(join(dir, "prompts.ndjson"), JSON.stringify({ id: msg.id, text }) + "\\n");',
    '  }',
    '});',
  ];
  return writeExecutableNodeScript(dir, `fake-${backend}-acp`, lines);
}

export function writeClaudeCliFixture(dir: string): string {
  const lines: string[] = [
    ...controlPollPreamble("process.env.ALOOK_FIXTURE_DIR || process.cwd()", true),
    'const sessionId = "claude-real-s1";',
    'const inputs = [];',
    'let initSent = false;',
    'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'const shouldHoldAck = () => existsSync(join(dir, "hold-ack"));',
    'pollControls((cmd) => {',
    '  if (cmd.cmd === "ack") {',
    '    const entry = inputs[cmd.index];',
    '    if (entry && !entry.acked) {',
    '      entry.acked = true;',
    '      write({ type: "user", isReplay: true, uuid: entry.uuid, session_id: sessionId });',
    '    }',
    '  } else if (cmd.cmd === "complete") {',
    '    const entry = inputs[cmd.index];',
    '    if (!entry) return;',
    '    if (cmd.text !== false) {',
    '      write({',
    '        type: "assistant",',
    '        session_id: sessionId,',
    '        message: { role: "assistant", content: [{ type: "text", text: "reply:" + entry.text }] },',
    '      });',
    '    }',
    '    write({ type: "result", subtype: "success", session_id: sessionId, user_message_uuid: entry.uuid });',
    '  } else if (cmd.cmd === "ownerless_error") {',
    '    write({',
    '      type: "result",',
    '      subtype: cmd.subtype || "error_max_turns",',
    '      session_id: sessionId,',
    '      result: cmd.message || "Reached max turns",',
    '    });',
    '  } else if (cmd.cmd === "idle_noise") {',
    '    write({ type: "system", subtype: "status", status: "compacting", session_id: sessionId });',
    '    write({ type: "system", subtype: "status", status: "background_idle", session_id: sessionId });',
    '  }',
    '});',
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'rl.on("line", (line) => {',
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    '  if (msg.type === "user" && msg.uuid) {',
    '    const text = msg.message?.content?.[0]?.text ?? "";',
    '    const entry = { uuid: msg.uuid, text, acked: false };',
    '    inputs.push(entry);',
    '    if (!initSent) {',
    '      initSent = true;',
    '      write({ type: "system", subtype: "init", session_id: sessionId });',
    '    }',
    '    if (!shouldHoldAck()) {',
    '      entry.acked = true;',
    '      write({ type: "user", isReplay: true, uuid: msg.uuid, session_id: sessionId });',
    '    }',
    '    appendFileSync(join(dir, "inputs.ndjson"), JSON.stringify({ uuid: msg.uuid, text }) + "\\n");',
    '  } else if (msg.type === "control_request" && msg.request?.subtype === "interrupt") {',
    '    const flag = join(dir, "auto-interrupt-ownerless");',
    '    if (existsSync(flag)) {',
    '      unlinkSync(flag);',
    '      write({',
    '        type: "result",',
    '        subtype: "error_during_execution",',
    '        terminal_reason: "aborted_tools",',
    '        is_error: true,',
    '        session_id: sessionId,',
    '      });',
    '    }',
    '    appendFileSync(join(dir, "interrupts.ndjson"), JSON.stringify(msg) + "\\n");',
    '  }',
    '});',
  ];
  return writeExecutableNodeScript(dir, "fake-claude", lines);
}

export function writeCodexCliFixture(dir: string, backend: "codex-app" | "codex-cli"): string {
  const threadId = `${backend}-real-th`;
  const lines: string[] = [
    ...controlPollPreamble("process.env.ALOOK_FIXTURE_DIR || process.cwd()", true),
    `const threadId = ${JSON.stringify(threadId)};`,
    'let turnSeq = 0;',
    'let activeTurnId = null;',
    'let activeText = "";',
    'let heldTurn = false;',
    'const write = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'function emitTurnStarted() {',
    '  turnSeq += 1;',
    '  activeTurnId = "turn-" + turnSeq;',
    '  write({',
    '    jsonrpc: "2.0",',
    '    method: "turn/started",',
    '    params: { threadId, turn: { id: activeTurnId, status: "inProgress" } },',
    '  });',
    '  appendFileSync(join(dir, "turns.ndjson"), JSON.stringify({ turnId: activeTurnId, text: activeText }) + "\\n");',
    '}',
    'pollControls((cmd) => {',
    '  if (cmd.cmd === "emit_turn_started" && heldTurn) {',
    '    heldTurn = false;',
    '    emitTurnStarted();',
    '  } else if (cmd.cmd === "complete" && activeTurnId) {',
    '    const turnId = activeTurnId;',
    '    const delta = { threadId, turnId, delta: "reply:" + activeText };',
    '    write({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: delta });',
    '    activeTurnId = null;',
    '    const done = { threadId, turn: { id: turnId, status: "completed" } };',
    '    write({ jsonrpc: "2.0", method: "turn/completed", params: done });',
    '  } else if (cmd.cmd === "idle_noise") {',
    '    const noise = { threadId, turnId: "turn-" + turnSeq, item: { type: "commandExecution" } };',
    '    write({ jsonrpc: "2.0", method: "item/started", params: noise });',
    '  }',
    '});',
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'rl.on("line", (line) => {',
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") {',
    '    write({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "codex-fixture" } } });',
    '  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {',
    '    write({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: threadId } } });',
    '  } else if (msg.method === "turn/start") {',
    '    activeText = msg.params?.input?.[0]?.text ?? "";',
    '    write({ jsonrpc: "2.0", id: msg.id, result: {} });',
    '    if (existsSync(join(dir, "hold-turn-started"))) {',
    '      heldTurn = true;',
    '      appendFileSync(join(dir, "held.ndjson"), JSON.stringify({ text: activeText }) + "\\n");',
    '    } else {',
    '      emitTurnStarted();',
    '    }',
    '  } else if (msg.method === "turn/steer" || msg.method === "turn/interrupt") {',
    '    const flagName = msg.method === "turn/steer" ? "reject-next-steer" : "reject-next-interrupt";',
    '    const flag = join(dir, flagName);',
    '    if (existsSync(flag)) {',
    '      unlinkSync(flag);',
    '      const errMsg = msg.method === "turn/steer" ? "steer rejected" : "turn already finished";',
    '      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: errMsg } });',
    '    } else {',
    '      write({ jsonrpc: "2.0", id: msg.id, result: {} });',
    '    }',
    '  } else if (msg.id !== undefined) {',
    '    write({ jsonrpc: "2.0", id: msg.id, result: {} });',
    '  }',
    '});',
  ];
  return writeExecutableNodeScript(dir, `fake-${backend}`, lines);
}

interface RealOpenCodeServer {
  readonly port: number;
  readonly sessionId: string;
  rejectNextSteer409: boolean;
  completeTurn(replyText?: string): void;
  emitIdleNoise(): void;
  close(): Promise<void>;
}

const OPENCODE_PATHS = [
  "/api/session",
  "/api/session/active",
  "/api/session/{sessionID}",
  "/api/session/{sessionID}/prompt",
  "/api/session/{sessionID}/inbox",
  "/api/session/{sessionID}/message",
  "/api/session/{sessionID}/message/{messageID}",
  "/api/session/{sessionID}/interrupt",
  "/api/session/{sessionID}/model",
  "/api/session/{sessionID}/permission",
  "/api/session/{sessionID}/permission/{requestID}/reply",
  "/api/event",
];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function startRealOpenCodeServer(pid: number): Promise<RealOpenCodeServer> {
  const sessionId = "ses_oc_real_http";
  const inputs: Array<Record<string, unknown>> = [];
  const messages: Array<Record<string, unknown>> = [];
  const sseClients = new Set<ServerResponse>();
  let active = false;
  let seq = 0;

  const state: RealOpenCodeServer = {
    port: 0,
    sessionId,
    rejectNextSteer409: false,
    completeTurn(replyText) {
      const drained = inputs.splice(0);
      for (const item of drained) messages.push(item);
      const lastText = String(drained.at(-1)?.text ?? "done");
      const assistantMsg = {
        id: `msg_asst_${++seq}`,
        type: "assistant",
        sessionID: sessionId,
        time: { created: Date.now(), completed: Date.now() },
        content: [{ type: "text", text: replyText ?? `reply:${lastText}` }],
      };
      const idleMsg = { id: `msg_idle_${++seq}`, type: "idle", outcome: "succeeded", sessionID: sessionId };
      messages.push(assistantMsg, idleMsg);
      active = false;
      for (const res of sseClients) {
        res.write(`data: ${JSON.stringify({ type: "message.created", data: assistantMsg })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: "message.created", data: idleMsg })}\n\n`);
      }
    },
    emitIdleNoise() {
      for (const res of sseClients) {
        res.write(`data: ${JSON.stringify({ type: "session.step.started", data: { sessionID: sessionId } })}\n\n`);
        const ev = { type: "session.compaction.started", data: { sessionID: sessionId } };
        res.write(`data: ${JSON.stringify(ev)}\n\n`);
      }
    },
    async close() {
      for (const res of sseClients) res.end();
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const sendJson = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (url.pathname === "/api/info") return sendJson(200, { version: "2.0.28", pid });
    if (url.pathname === "/openapi.json") {
      return sendJson(200, { paths: Object.fromEntries(OPENCODE_PATHS.map((p) => [p, {}])) });
    }
    if (url.pathname === "/api/session" && req.method === "POST") return sendJson(200, { data: { id: sessionId } });
    if (url.pathname === "/api/session/active") {
      return sendJson(200, { data: active ? { [sessionId]: { type: "running" } } : {} });
    }
    if (url.pathname === "/api/event") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(": connected\n\n");
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }
    if (url.pathname.endsWith("/permission")) return sendJson(200, { data: [] });
    if (url.pathname.endsWith("/inbox")) return sendJson(200, { data: inputs });
    if (url.pathname.endsWith("/message")) {
      return sendJson(200, { data: [...messages].reverse(), cursor: { previous: null, next: null } });
    }
    if (url.pathname.endsWith("/prompt") && req.method === "POST") {
      const body = JSON.parse(await readBody(req)) as Record<string, unknown>;
      if (body.delivery === "steer" && state.rejectNextSteer409) {
        state.rejectNextSteer409 = false;
        return sendJson(409, { error: "busy_steer_rejected" });
      }
      active = true;
      const item = { ...body, type: "user", sessionID: sessionId };
      inputs.push(item);
      return sendJson(200, { data: item });
    }
    return sendJson(404, { error: "unknown_route" });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind OpenCode test HTTP server");
  (state as { port: number }).port = address.port;
  return state;
}

export function writePiDurableSdkFixture(dir: string): string {
  const scopeDir = join(dir, "node_modules", "@earendil-works");
  const pdDir = join(scopeDir, "pi-durable");
  const piAiDir = join(scopeDir, "pi-ai");
  const chordDir = join(scopeDir, "chord");
  mkdirSync(pdDir, { recursive: true });
  mkdirSync(piAiDir, { recursive: true });
  mkdirSync(chordDir, { recursive: true });

  writeFileSync(
    join(chordDir, "package.json"),
    JSON.stringify({ name: "@earendil-works/chord", type: "module", exports: { "./context": "./context.mjs" } }),
  );
  writeFileSync(join(chordDir, "context.mjs"), "export const BACKGROUND_CONTEXT = {};\n");
  writeFileSync(
    join(piAiDir, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-ai",
      type: "module",
      exports: { ".": "./index.mjs", "./models": "./models.mjs", "./providers/all": "./providers.mjs" },
    }),
  );
  writeFileSync(join(piAiDir, "index.mjs"), "export class InMemoryCredentialStore { async modify() {} }\n");
  writeFileSync(join(piAiDir, "models.mjs"), 'export const getSupportedThinkingLevels = () => ["medium", "high"];\n');
  writeFileSync(
    join(piAiDir, "providers.mjs"),
    [
      "export function builtinModels() {",
      "  return {",
      '    getProvider: (id) => (id === "missing" ? null : { id }),',
      '    getModel: (provider, id) => (id === "bad" ? null : { provider, id, name: id }),',
      '    getModels: () => [{ provider: "openai", id: "gpt", name: "GPT" }],',
      "  };",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(pdDir, "package.json"),
    JSON.stringify({
      name: "@earendil-works/pi-durable",
      type: "module",
      exports: {
        ".": "./index.mjs",
        "./storage/sqlite/node": "./storage.mjs",
        "./env/node": "./env.mjs",
        "./tools": "./tools.mjs",
      },
    }),
  );
  writeFileSync(join(pdDir, "storage.mjs"), "export async function openNodeSqliteStorage() { return {}; }\n");
  writeFileSync(join(pdDir, "env.mjs"), "export class NodeExecutionEnv {}\n");
  writeFileSync(join(pdDir, "tools.mjs"), "export const CodingTools = {};\n");

  const entryPath = join(pdDir, "index.mjs");
  const lines = [
    ...controlPollPreamble(JSON.stringify(dir)),
    'let entrySeq = 0;',
    'let watchCb = null;',
    'const rootQueue = [];',
    'export function createRegistry() { return { install() {} }; }',
    'export const Harness = {',
    '  async open(_storage, opts) {',
    '    const timer = pollControls((cmd) => {',
    '      if (cmd.cmd === "complete" && rootQueue.length > 0) {',
    '        const item = rootQueue.shift();',
    '        entrySeq += 1;',
    '        const toolCall = cmd.withTool ? [{ type: "toolCall", id: "tc-1", name: "Bash", arguments: {} }] : [];',
    '        const resItem = { role: "toolResult", toolCallId: "tc-1", content: "ok", isError: false };',
    '        const toolRes = cmd.withTool ? [resItem] : [];',
    '        const entries = [{',
    '          id: entrySeq,',
    '          model: [{',
    '            role: "assistant",',
    '            model: "gpt",',
    '            provider: "openai",',
    '            responseId: "resp-" + entrySeq,',
    '            content: [',
    '              { type: "thinking", thinking: "plan" },',
    '              { type: "text", text: "reply:" + item.text },',
    '              ...toolCall,',
    '            ],',
    '            usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1 },',
    '          }, ...toolRes],',
    '        }];',
    '        watchCb?.({ kind: "value", value: { entries, docs: cmd.live ? { "pi.live": cmd.live } : {} } });',
    '        item.resolve({ status: cmd.status || "done", reason: cmd.reason });',
    '      } else if (cmd.cmd === "live") {',
    '        watchCb?.({ kind: "value", value: { entries: [], docs: { "pi.live": cmd.live } } });',
    '      } else if (cmd.cmd === "report") {',
    '        opts?.onReport?.({ message: cmd.message || "task note" });',
    '      } else if (cmd.cmd === "idle_noise") {',
    '        const live = { compactions: [{ blocking: true }] };',
    '        watchCb?.({ kind: "value", value: { entries: [], docs: { "pi.live": live } } });',
    '      }',
    '    });',
    '    const makeConv = (id, savedAgent) => ({',
    '      id,',
    '      async agent() { return savedAgent; },',
    '      async configure() {},',
    '      async watch() {',
    '        return {',
    '          value: { entries: [], docs: {} },',
    '          start(cb) { watchCb = cb; },',
    '          async stop() {},',
    '          closed: new Promise(() => {}),',
    '        };',
    '      },',
    '      async waitForIdle() {},',
    '      async abort() {',
    '        const item = rootQueue.shift();',
    '        item?.resolve({ status: "unanswered", reason: "aborted" });',
    '      },',
    '      async submit(req) {',
    '        appendFileSync(join(dir, "submits.ndjson"), JSON.stringify(req) + "\\n");',
    '        if (req.whenIdle === "reject") {',
    '          const raceFlag = join(dir, "race-complete-then-idle");',
    '          if (existsSync(raceFlag)) {',
    '            unlinkSync(raceFlag);',
    '            const item = rootQueue.shift();',
    '            if (item) {',
    '              entrySeq += 1;',
    '              const msg = { role: "assistant", content: [{ type: "text", text: "reply:" + item.text }] };',
    '              watchCb?.({ kind: "value", value: { entries: [{ id: entrySeq, model: [msg] }], docs: {} } });',
    '              item.resolve({ status: "done" });',
    '            }',
    '            await new Promise((r) => setTimeout(r, 15));',
    '            const err = new Error("conversation idle"); err.name = "ConversationIdle"; throw err;',
    '          }',
    '          const rejectFlag = join(dir, "reject-next-busy");',
    '          if (existsSync(rejectFlag)) {',
    '            unlinkSync(rejectFlag);',
    '            const err = new Error("conversation idle"); err.name = "ConversationIdle"; throw err;',
    '          }',
    '          return { wait: async () => ({ status: "done" }) };',
    '        }',
    '        return { wait: () => new Promise((resolve) => rootQueue.push({ text: req.content, resolve })) };',
    '      },',
    '    });',
    '    return {',
    '      resume() {},',
    '      async close() { clearInterval(timer); },',
    '      async conversation(id) {',
    '        if (id === 999) return null;',
    '        return makeConv(id, { cwd: dir, instructions: "", model: { provider: "openai", modelId: "gpt" } });',
    '      },',
    '      async createConversation({ agent }) { return makeConv(77, agent); },',
    '    };',
    '  },',
    '};',
  ];
  writeFileSync(entryPath, lines.join("\n") + "\n", "utf8");
  return entryPath;
}

export function writeCopilotSdkFixture(dir: string): string {
  const entryPath = join(dir, "copilot-sdk-fixture.mjs");
  const lines = [
    ...controlPollPreamble(JSON.stringify(dir)),
    'let seq = 0;',
    'let listener = null;',
    'let lastText = "";',
    'let releaseBusy = null;',
    'export const approveAll = () => true;',
    'export const RuntimeConnection = { forStdio: (opts) => opts };',
    'export class CopilotClient {',
    '  async start() {',
    '    this.timer = pollControls((cmd) => {',
    '      if (cmd.cmd === "complete") {',
    '        listener?.({ type: "assistant.message_delta", data: { deltaContent: "reply:" + lastText } });',
    '        listener?.({ type: "session.idle", data: {} });',
    '      } else if (cmd.cmd === "release_busy") {',
    '        releaseBusy?.(); releaseBusy = null;',
    '      } else if (cmd.cmd === "emit_event") {',
    '        listener?.(cmd.event);',
    '      } else if (cmd.cmd === "idle_noise") {',
    '        listener?.({ type: "assistant.turn_start", data: { turnId: "stale-bg" } });',
    '        listener?.({ type: "session.warning", data: { warningType: "mcp", message: "bg noise" } });',
    '      }',
    '    });',
    '  }',
    '  async stop() { clearInterval(this.timer); }',
    '  async listModels() {',
    '    const efforts = ["low", "high"];',
    '    return [{ id: "gpt-5", name: "GPT-5", supportedReasoningEfforts: efforts, defaultReasoningEffort: "high" }];',
    '  }',
    '  async resumeSession(id) {',
    '    if (id === "missing") throw new Error("session not found");',
    '    return this.createSession(id);',
    '  }',
    '  async createSession(forcedId) {',
    '    return {',
    '      sessionId: typeof forcedId === "string" ? forcedId : "cop-real-s1",',
    '      on(fn) { listener = fn; },',
    '      async send({ prompt, mode }) {',
    '        appendFileSync(join(dir, "sends.ndjson"), JSON.stringify({ prompt, mode }) + "\\n");',
    '        if (mode === "enqueue") {',
    '          const throwIdle = join(dir, "throw-next-idle");',
    '          if (existsSync(throwIdle)) { unlinkSync(throwIdle); throw new Error("idle send failed"); }',
    '          lastText = prompt;',
    '          const staleIdle = join(dir, "stale-idle-before-ack");',
    '          if (existsSync(staleIdle)) {',
    '            unlinkSync(staleIdle);',
    '            listener?.({ type: "session.idle", data: {} });',
    '          }',
    '        } else {',
    '          const holdFlag = join(dir, "hold-busy-after-idle");',
    '          if (existsSync(holdFlag)) {',
    '            unlinkSync(holdFlag);',
    '            listener?.({ type: "session.idle", data: {} });',
    '            await new Promise((resolve) => { releaseBusy = resolve; });',
    '            return "m-" + (++seq);',
    '          }',
    '          const idleThrowFlag = join(dir, "idle-then-throw-busy");',
    '          if (existsSync(idleThrowFlag)) {',
    '            unlinkSync(idleThrowFlag);',
    '            listener?.({ type: "assistant.message_delta", data: { deltaContent: "reply:" + lastText } });',
    '            listener?.({ type: "session.idle", data: {} });',
    '            throw new Error("session already idle");',
    '          }',
    '          const throwFlag = join(dir, "throw-next-busy");',
    '          if (existsSync(throwFlag)) { unlinkSync(throwFlag); throw new Error("busy send failed"); }',
    '        }',
    '        const id = "m-" + (++seq);',
    '        const skipAck = join(dir, "skip-next-ack");',
    '        if (mode === "immediate" && existsSync(skipAck)) unlinkSync(skipAck);',
    '        else listener?.({ type: "user.message", data: { messageId: id } });',
    '        return id;',
    '      },',
    '      async abort() { listener?.({ type: "session.idle", data: { aborted: true } }); },',
    '      async disconnect() {},',
    '    };',
    '  }',
    '}',
  ];
  writeFileSync(entryPath, lines.join("\n") + "\n", "utf8");
  return entryPath;
}

export function writeQoderSdkFixture(dir: string): string {
  const entryPath = join(dir, "qoder-sdk-fixture.mjs");
  const lines = [
    ...controlPollPreamble(JSON.stringify(dir)),
    'export const qodercliAuth = () => ({});',
    'export const accessToken = () => ({});',
    'export const serviceAccount = () => ({});',
    'export const ProcessTransport = { default: "default" };',
    'export const startDaemon = async () => ({',
    '  async getModels() {',
    '    return [{ value: "q-1", displayName: "Qoder 1", isDefault: true, efforts: ["high"], defaultEffort: "high" }];',
    '  },',
    '  async stop() {},',
    '});',
    'export const shutdownDaemon = async () => {};',
    'export function query({ prompt, options }) {',
    '  const sid = options.resume || options.sessionId;',
    '  const out = [];',
    '  const pending = [];',
    '  let wake;',
    '  let done = false;',
    '  const push = (frame) => { out.push(frame); wake?.(); wake = undefined; };',
    '  const timer = pollControls((cmd) => {',
    '    if (cmd.cmd === "complete_all") {',
    '      for (const msg of pending.splice(0)) {',
    '        push({ type: "command_lifecycle", session_id: sid, command_uuid: msg.uuid, state: "started" });',
    '        if (cmd.rich) {',
    '          push({ type: "stream_event", session_id: sid, event: { type: "message_start" } });',
    '          const think = { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "t" } };',
    '          const delta = { type: "content_block_delta", delta: { type: "text_delta", text: "d" } };',
    '          push({ type: "stream_event", session_id: sid, event: think });',
    '          push({ type: "stream_event", session_id: sid, event: delta });',
    '          const childMsg = { model: "q-1", id: "m-child", content: [] };',
    '          push({ type: "assistant", session_id: sid, parent_tool_use_id: "p1", message: childMsg });',
    '          const toolBlock = { type: "tool_use", id: "tu-1", name: "Bash", input: {} };',
    '          const toolMsg = { model: "q-1", id: "m1", content: [toolBlock] };',
    '          push({ type: "assistant", session_id: sid, message: toolMsg });',
    '          const resBlock = { type: "tool_result", tool_use_id: "tu-1", content: "ok", is_error: false };',
    '          push({ type: "user", session_id: sid, message: { content: [resBlock] } });',
    '        } else {',
    '          const content = [{ type: "text", text: "reply:" + msg.text }];',
    '          push({ type: "assistant", session_id: sid, message: { role: "assistant", content } });',
    '        }',
    '        const usage = {',
    '          input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 1, cache_creation_input_tokens: 1,',
    '        };',
    '        push({',
    '          type: "result",',
    '          subtype: cmd.isError ? "error" : "success",',
    '          session_id: sid,',
    '          is_error: Boolean(cmd.isError),',
    '          ...(cmd.isError ? { errors: ["boom"] } : {}),',
    '          ...(cmd.rich ? { usage } : {}),',
    '        });',
    '        push({ type: "command_lifecycle", session_id: sid, command_uuid: msg.uuid, state: "completed" });',
    '      }',
    '    } else if (cmd.cmd === "cancel_last_queued") {',
    '      const msg = pending.pop();',
    '      if (msg) push({ type: "command_lifecycle", session_id: sid, command_uuid: msg.uuid, state: "cancelled" });',
    '    } else if (cmd.cmd === "start_and_cancel_last") {',
    '      const msg = pending.pop();',
    '      if (msg) {',
    '        push({ type: "command_lifecycle", session_id: sid, command_uuid: msg.uuid, state: "started" });',
    '        push({ type: "command_lifecycle", session_id: sid, command_uuid: msg.uuid, state: "cancelled" });',
    '      }',
    '    } else if (cmd.cmd === "idle_noise") {',
    '      push({ type: "system", subtype: "status", status: "compacting", session_id: sid });',
    '      push({ type: "system", subtype: "compact_boundary", session_id: sid });',
    '    }',
    '  });',
    '  (async () => {',
    '    if (options.resume === "missing") return;',
    '    push({ type: "system", subtype: "init", session_id: sid, model: "q-1" });',
    '    for await (const msg of prompt) {',
    '      const text = msg.message?.content?.[0]?.text ?? "";',
    '      pending.push({ uuid: msg.uuid, text });',
    '      appendFileSync(join(dir, "qoder-msgs.ndjson"), JSON.stringify({ uuid: msg.uuid, text }) + "\\n");',
    '    }',
    '  })();',
    '  return {',
    '    async initializationResult() {',
    '      if (options.resume === "missing") throw new Error("session history missing");',
    '    },',
    '    async interrupt() {},',
    '    async close() { done = true; clearInterval(timer); wake?.(); },',
    '    async *[Symbol.asyncIterator]() {',
    '      while (!done) {',
    '        if (out.length) { yield out.shift(); continue; }',
    '        await new Promise((r) => { wake = r; });',
    '      }',
    '    },',
    '  };',
    '}',
  ];
  writeFileSync(entryPath, lines.join("\n") + "\n", "utf8");
  return entryPath;
}

export function writeCursorSdkFixture(dir: string): string {
  const entryPath = join(dir, "cursor-sdk-fixture.mjs");
  const lines = [
    ...controlPollPreamble(JSON.stringify(dir)),
    'let seq = 0;',
    'const runs = [];',
    'let lastOnDelta = null;',
    'export class JsonlLocalAgentStore {}',
    'export const Cursor = {',
    '  models: {',
    '    list: async () => [{',
    '      id: "m1",',
    '      displayName: "Model 1",',
    '      parameters: [{ id: "reasoning_effort", values: [{ value: "high", displayName: "High" }] }],',
    '    }],',
    '  },',
    '};',
    'function makeAgent(agentId) {',
    '  const timer = pollControls((cmd) => {',
    '    if (cmd.cmd === "complete" && runs.length > 0) {',
    '      const run = runs.shift();',
    '      if (cmd.rich) {',
    '        run.onDelta?.({ update: { type: "thinking-delta", text: "plan" } });',
    '        const tcStart = { type: "tool-call-started", callId: "tc-1", toolCall: { type: "Bash", args: {} } };',
    '        const tcRes = { result: { status: "success" } };',
    '        const tcEnd = { type: "tool-call-completed", callId: "tc-1", toolCall: tcRes };',
    '        run.onDelta?.({ update: tcStart });',
    '        run.onDelta?.({ update: tcEnd });',
    '      } else if (!cmd.noDelta) {',
    '        run.onDelta?.({ update: { type: "text-delta", text: "reply:" + run.text } });',
    '      }',
    '      run.resolve({',
    '        status: cmd.status || "finished",',
    '        result: "reply:" + run.text,',
    '        ...(cmd.rich ? {',
    '          model: { id: "m1" },',
    '          responseId: "r-1",',
    '          usage: { inputTokens: 8, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1 },',
    '        } : {}),',
    '        ...(cmd.status === "error" ? { error: { message: "cursor failed" } } : {}),',
    '      });',
    '    } else if (cmd.cmd === "idle_noise" && runs.length === 0) {',
    '      lastOnDelta?.({ update: { type: "text-delta", text: "stale-after-finish" } });',
    '    }',
    '  });',
    '  return {',
    '    agentId,',
    '    model: { id: "m1" },',
    '    async close() { clearInterval(timer); },',
    '    async send(text, { onDelta }) {',
    '      lastOnDelta = onDelta;',
    '      const id = "run-" + (++seq);',
    '      appendFileSync(join(dir, "csdk-sends.ndjson"), JSON.stringify({ id, text }) + "\\n");',
    '      let resolveRun;',
    '      const promise = new Promise((resolve) => { resolveRun = resolve; });',
    '      runs.push({ id, text, onDelta, resolve: resolveRun });',
    '      return {',
    '        id,',
    '        wait: () => promise,',
    '        async cancel() { resolveRun?.({ status: "cancelled" }); },',
    '        async steer(msg) {',
    '          appendFileSync(join(dir, "csdk-steers.ndjson"), JSON.stringify({ msg }) + "\\n");',
    '          const flag = join(dir, "throw-next-steer");',
    '          if (existsSync(flag)) { unlinkSync(flag); throw new Error("run just completed"); }',
    '          const retFlag = join(dir, "return-follow-up");',
    '          if (existsSync(retFlag)) { unlinkSync(retFlag); return "follow_up"; }',
    '          return "complete_delivered";',
    '        },',
    '      };',
    '    },',
    '  };',
    '}',
    'export const Agent = {',
    '  async create() { return makeAgent("csdk-real-1"); },',
    '  async resume(id) {',
    '    if (id === "missing") { const e = new Error("missing"); e.name = "AgentNotFoundError"; throw e; }',
    '    return makeAgent(id);',
    '  },',
    '};',
  ];
  writeFileSync(entryPath, lines.join("\n") + "\n", "utf8");
  return entryPath;
}
