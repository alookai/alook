import type { EventEmitter } from "node:events";
import type {
  AdapterLaunchContext,
  LaneStopInput,
  RuntimeLaneEventMap,
  SpawnedProcess,
  SpawnedProcessHandle,
} from "../../internal/adapter.js";
import { killProcessTree, SESSION_STOP_GRACE_MS } from "../../internal/kill-tree.js";
import {
  allocateLoopbackPort,
  HOST,
  OpenCodePortBindError,
  PORT_ATTEMPTS,
  type OpenCodeServiceLaneOptions,
  type OpenCodeServiceProcessFactory,
  type ServiceIdentity,
} from "./service-protocol.js";

export interface ServiceProcessState {
  stdoutBuffer: string;
  stderrBuffer: string;
  serviceGeneration: number;
  serviceActivated: boolean;
  processStartError: Error | null;
  spawnPromise: Promise<SpawnedProcess> | null;
  readonly processStopPromises: WeakMap<object, Promise<void>>;
  terminalProcessGeneration: number | null;
  identityFailed: boolean;
}

export function createServiceProcessState(): ServiceProcessState {
  return {
    stdoutBuffer: "",
    stderrBuffer: "",
    serviceGeneration: 0,
    serviceActivated: false,
    processStartError: null,
    spawnPromise: null,
    processStopPromises: new WeakMap<object, Promise<void>>(),
    terminalProcessGeneration: null,
    identityFailed: false,
  };
}

export interface ServiceProcessHost {
  readonly events: EventEmitter;
  readonly processState: ServiceProcessState;
  readonly factory: OpenCodeServiceProcessFactory;
  readonly ctx: AdapterLaunchContext;
  readonly options: OpenCodeServiceLaneOptions;
  readonly password: string;
  isStopping(): boolean;
  isReady(): boolean;
  setReady(ready: boolean): void;
  isExitSuppressed(): boolean;
  getRequestedStopReason(): string | undefined;
  getProcess(): SpawnedProcessHandle | null;
  setProcess(proc: SpawnedProcessHandle | null): void;
  getIdentity(): ServiceIdentity | null;
  setIdentity(identity: ServiceIdentity | null): void;
  setBaseUrl(url: string): void;
  assertRunning(): void;
  waitForCompatibility(generation: number): Promise<void>;
  abortRuntime(error: Error): void;
  stop(input?: LaneStopInput): Promise<void>;
}

export function isProcessClosed(proc: SpawnedProcessHandle): boolean {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function stopProcessOnce(
  state: ServiceProcessState,
  proc: SpawnedProcessHandle,
  input: LaneStopInput,
): Promise<void> {
  const existing = state.processStopPromises.get(proc);
  if (existing) return existing;
  const stopping = (async () => {
    if (proc.pid) {
      await killProcessTree(proc.pid, { graceMs: input.forceAfterMs ?? SESSION_STOP_GRACE_MS });
    } else if (!isProcessClosed(proc)) {
      proc.kill(input.signal ?? "SIGTERM");
    }
  })();
  state.processStopPromises.set(proc, stopping);
  return stopping;
}

export async function stopPhysicalProcessOnce(
  host: ServiceProcessHost,
  input: LaneStopInput,
): Promise<void> {
  let proc = host.getProcess();
  const pendingSpawn = host.processState.spawnPromise;
  if (!proc && pendingSpawn) {
    try {
      proc = (await pendingSpawn).process;
    } catch {
      return;
    }
  }
  if (!proc) return;
  await stopProcessOnce(host.processState, proc, input);
}

async function killCandidateProcess(host: ServiceProcessHost): Promise<void> {
  const proc = host.getProcess();
  host.setProcess(null);
  host.setIdentity(null);
  if (!proc) return;
  await stopProcessOnce(host.processState, proc, { signal: "SIGKILL", forceAfterMs: 0 });
}

function handleProcessExit(
  host: ServiceProcessHost,
  proc: SpawnedProcessHandle,
  generation: number,
  code: number | null,
  signal: string | null,
): void {
  const identity = host.getIdentity();
  if (identity?.generation !== generation || identity.process !== proc) return;
  if (host.processState.terminalProcessGeneration === generation) return;
  host.processState.terminalProcessGeneration = generation;
  const error = new Error("OpenCode service exited");
  host.abortRuntime(error);
  if (host.isExitSuppressed() || !host.processState.serviceActivated) return;
  host.events.emit("exit", {
    code,
    signal,
    reason: host.getRequestedStopReason() ? "requested" : "runtime_exit",
  } satisfies RuntimeLaneEventMap["exit"]);
}

function handleActiveProcessError(
  host: ServiceProcessHost,
  proc: SpawnedProcessHandle,
  generation: number,
  value: unknown,
): void {
  const identity = host.getIdentity();
  if (
    identity?.generation !== generation
    || identity.process !== proc
    || host.processState.terminalProcessGeneration === generation
  ) return;
  host.processState.terminalProcessGeneration = generation;
  const error = value instanceof Error ? value : new Error("OpenCode service process failed");
  host.abortRuntime(error);
  void host.stop({ reason: "runtime_error", forceAfterMs: 0 });
  host.events.emit("error", error);
  host.events.emit("exit", {
    code: null,
    signal: null,
    reason: "runtime_exit",
  } satisfies RuntimeLaneEventMap["exit"]);
}

function attachProcessListeners(
  host: ServiceProcessHost,
  proc: SpawnedProcessHandle,
  generation: number,
): void {
  const state = host.processState;
  proc.stdout?.on("data", (chunk) => {
    if (host.getIdentity()?.generation !== generation) return;
    const text = chunk.toString();
    state.stdoutBuffer += text;
    const lines = state.stdoutBuffer.split("\n");
    state.stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        host.options.onRawStdoutLine?.(line);
      } catch {
        // Observability must not affect the service protocol.
      }
    }
  });
  proc.stderr?.on("data", (chunk) => {
    if (host.getIdentity()?.generation !== generation) return;
    const text = chunk.toString();
    state.stderrBuffer = `${state.stderrBuffer}${text}`.slice(-4096);
    host.events.emit("stderr", text);
  });
  proc.on("error", (error) => {
    if (host.getIdentity()?.generation !== generation || host.isExitSuppressed()) return;
    if (!state.serviceActivated) {
      state.processStartError = error instanceof Error ? error : new Error("OpenCode service process failed to start");
      host.abortRuntime(state.processStartError);
      return;
    }
    handleActiveProcessError(host, proc, generation, error);
  });
  proc.on("exit", (code, signal) => handleProcessExit(host, proc, generation, code, signal));
}

export async function startServiceProcess(host: ServiceProcessHost): Promise<void> {
  const state = host.processState;
  const attempts = host.options.portAttempts ?? PORT_ATTEMPTS;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const port = await (host.options.allocatePort ?? allocateLoopbackPort)();
    host.assertRunning();
    const generation = ++state.serviceGeneration;
    host.setBaseUrl(`http://${HOST}:${port}`);
    state.stderrBuffer = "";
    state.serviceActivated = false;
    state.processStartError = null;
    state.terminalProcessGeneration = null;
    try {
      const spawnPromise = host.factory.spawnService(host.ctx, port, host.password);
      state.spawnPromise = spawnPromise;
      const spawned = await spawnPromise;
      const pid = spawned.process.pid;
      if (!Number.isInteger(pid) || Number(pid) < 1) {
        throw new Error("OpenCode service did not expose a process id");
      }
      host.setProcess(spawned.process);
      host.setIdentity({ generation, process: spawned.process, pid: Number(pid) });
      attachProcessListeners(host, spawned.process, generation);
      host.assertRunning();
      await host.waitForCompatibility(generation);
      host.assertRunning();
      return;
    } catch (error) {
      lastError = error;
      if (host.isStopping()) throw error;
      const retryable = error instanceof OpenCodePortBindError
        || (error instanceof Error && /EADDRINUSE|address already in use/i.test(error.message));
      await killCandidateProcess(host);
      if (!retryable || attempt === attempts) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("OpenCode service failed to start");
}

function failPidIdentity(host: ServiceProcessHost): void {
  if (host.processState.identityFailed) return;
  host.processState.identityFailed = true;
  host.setReady(false);
  host.events.emit("exit", {
    code: null,
    signal: null,
    reason: "runtime_exit",
  } satisfies RuntimeLaneEventMap["exit"]);
  void host.stop({ reason: "service_identity_changed", forceAfterMs: 0 });
}

export function checkIdentityMatches(host: ServiceProcessHost): boolean {
  const identity = host.getIdentity();
  const proc = host.getProcess();
  const matches = !!identity
    && identity.process === proc
    && identity.process.pid === identity.pid
    && !isProcessClosed(identity.process);
  if (
    !matches
    && identity
    && identity.process === proc
    && identity.process.pid !== identity.pid
    && host.isReady()
    && !host.isStopping()
  ) {
    failPidIdentity(host);
  }
  return matches;
}
