import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { AdapterEvent, RuntimeLane, SpawnedProcessHandle } from "../internal/adapter.js";

export type RpcMessage = Record<string, unknown>;

export type RpcRequest = {
  id: number;
  method: string;
  params: Record<string, unknown>;
};

export type FakeAcpProcess = SpawnedProcessHandle & {
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: PassThrough;
  emit(event: string, ...args: unknown[]): boolean;
  finish(code?: number | null, signal?: NodeJS.Signals | null): void;
};

export function createFakeAcpProcess(options: {
  onMessage?: (process: FakeAcpProcess, message: RpcMessage) => void;
  pid?: number;
  kill?: (signal?: NodeJS.Signals) => boolean;
} = {}): FakeAcpProcess {
  const proc = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    pid: options.pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: options.kill ?? (() => true),
    finish(code: number | null = 0, signal: NodeJS.Signals | null = null) {
      proc.exitCode = code;
      proc.signalCode = signal;
      proc.emit("exit", code, signal);
    },
  });
  const fake = proc as unknown as FakeAcpProcess;
  if (options.onMessage) {
    const onMessage = options.onMessage;
    let buffer = "";
    proc.stdin.on("data", (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) onMessage(fake, JSON.parse(line) as RpcMessage);
      }
    });
  }
  return fake;
}

export function createFakeRpcProcess(
  onRequest: (request: RpcRequest, respond: (result: unknown) => void) => void,
  options: {
    kill?: (signal?: NodeJS.Signals) => boolean;
    writeResponse?: (stdout: PassThrough, payload: Buffer) => void;
  } = {},
): { process: FakeAcpProcess; requests: RpcRequest[] } {
  const requests: RpcRequest[] = [];
  const writeResponse = options.writeResponse ?? ((stdout, payload) => { stdout.write(payload); });
  const process = createFakeAcpProcess({
    kill: options.kill,
    onMessage: (proc, raw) => {
      const request = raw as unknown as RpcRequest;
      requests.push(request);
      onRequest(request, (result) => queueMicrotask(() => {
        writeResponse(proc.stdout, Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`));
      }));
    },
  });
  return { process, requests };
}

export function sendJsonRpc(process: FakeAcpProcess, message: RpcMessage): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}

export function respondJsonRpc(process: FakeAcpProcess, request: { id?: unknown }, result: unknown): void {
  sendJsonRpc(process, { id: request.id, result });
}

export function failJsonRpc(
  process: FakeAcpProcess,
  request: { id?: unknown },
  message: string,
  options: { code?: number; data?: unknown } = {},
): void {
  sendJsonRpc(process, {
    id: request.id,
    error: {
      code: options.code ?? -32000,
      message,
      ...(options.data === undefined ? {} : { data: options.data }),
    },
  });
}

export function collectLaneEvents(lane: Pick<RuntimeLane, "on">): AdapterEvent[] {
  const events: AdapterEvent[] = [];
  lane.on("runtime_event", (event) => events.push(event));
  lane.on("error", () => {});
  return events;
}

export function fsError(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}
