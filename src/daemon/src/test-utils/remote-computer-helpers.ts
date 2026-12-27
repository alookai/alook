import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { createComputerDriverWithProvider, createFakeComputerProvider } from "@alook/computer-driver/testing";
import { loadOrCreateMachineE2eeKey, sealTunnelReq } from "../clones/e2ee.js";
import { handleRemoteComputerTunnelReq } from "../credentials/proxy-local-computer.js";
import { LOCAL_COMPUTER_PATH } from "../credentials/local-paths.js";
import { createDaemonBotSync } from "../daemon/daemon-bot-sync.js";
import { createLogger } from "../logger.js";
import type { PiiProxy } from "../pii/proxy.js";

export type CleanupList = Array<() => Promise<void> | void>;

export function createTestHelpers(cleanups: CleanupList) {
  function mkTmp(prefix = "alook-remote-comp-"): string {
    const dirPath = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    cleanups.push(() => fs.rmSync(dirPath, { recursive: true, force: true }));
    return dirPath;
  }

  async function listenLocalServer(handler: http.RequestListener): Promise<string> {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as { port: number };
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return `http://127.0.0.1:${port}`;
  }

  return { mkTmp, listenLocalServer };
}

export function makeBlockingPiiProxy(secret: string): PiiProxy {
  const hit = [{ id: "test.secret", name: "Test Secret" }];
  return {
    hasEnabledFilters: () => true,
    filterWithResult: async (_botId, text) => ({
      text,
      triggeredFilters: text.includes(secret) ? hit : [],
    }),
    filterBatchWithResult: async (_botId, texts) => ({
      texts: [...texts],
      triggeredFilters: texts.some((t) => t.includes(secret)) ? hit : [],
    }),
    local: async () => ({ revision: 1, plugins: [] }),
  };
}

export const HOST_INFO_RPC = {
  kind: "computer",
  payload: { op: "run", params: { code: "return await c.hostInfo();" } },
} as const;
export type MachineKey = ReturnType<typeof loadOrCreateMachineE2eeKey>;

export function makeMacDriver(
  onCaptureDisplay?: (cmd: { op: string; params?: unknown }) => unknown,
) {
  const base = createComputerDriverWithProvider(createFakeComputerProvider({ platform: "macos" }));
  if (!onCaptureDisplay) return base;
  return {
    ...base,
    execute: async (cmd: { op: string; params?: unknown }) =>
      cmd.op === "captureDisplay" ? onCaptureDisplay(cmd) : base.execute(cmd as never),
  };
}

export function makePostComputer(proxyUrl: string) {
  return (voucher: string, body: unknown, machine?: string) => {
    const query = machine ? `?machine=${encodeURIComponent(machine)}` : "";
    return fetch(`${proxyUrl}${LOCAL_COMPUTER_PATH}${query}`, {
      method: "POST",
      headers: { authorization: `Bearer ${voucher}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  };
}

export async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

type TunnelCtx = Parameters<typeof handleRemoteComputerTunnelReq>[1];

export async function sendSealedTunnelReq(opts: {
  src?: string;
  dst?: string;
  srcKey: MachineKey;
  dstKey: MachineKey;
  agentId: string;
  requestId: string;
  inner: unknown;
  ctx: Omit<TunnelCtx, "selfMachineId" | "e2eeKey" | "hasLocalBot"> & {
    hasLocalBot?: (id: string) => boolean;
  };
}) {
  const src = opts.src ?? "cm_A";
  const dst = opts.dst ?? "cm_B";
  const aad = { src, dst, agentId: opts.agentId, requestId: opts.requestId, kind: "rpc" as const };
  const { envelope, resKey } = sealTunnelReq(opts.srcKey, opts.dstKey.pubKeyB64Url, aad, opts.inner);
  const res = await handleRemoteComputerTunnelReq(
    {
      type: "machine:tunnel_req",
      requestId: opts.requestId,
      kind: "rpc",
      agentId: opts.agentId,
      sourceMachineId: src,
      sourcePubKey: opts.srcKey.pubKeyB64Url,
      envelope,
    },
    {
      selfMachineId: dst,
      e2eeKey: opts.dstKey,
      hasLocalBot: opts.ctx.hasLocalBot ?? (() => false),
      ...opts.ctx,
      ...(opts.ctx.isAllowedRemoteBot ? { isAllowedRemoteBot: opts.ctx.isAllowedRemoteBot } : {}),
      ...(opts.ctx.isAllowedPeerMachine ? { isAllowedPeerMachine: opts.ctx.isAllowedPeerMachine } : {}),
    },
  );
  return { res, aad, resKey };
}

export function makeTestBotSync(serverUrl: string, header: string) {
  return createDaemonBotSync({
    serverUrl,
    machineKey: "cmk_B",
    stopSignal: new AbortController().signal,
    log: createLogger({ header }),
    timeline: { pendingIdleResetEvents: () => [] } as never,
    isStopping: () => false,
    getBroker: () => null,
    getManager: () => null,
    getChannel: () => null,
    invalidateAgentUnreadBoundary: () => {},
  });
}
