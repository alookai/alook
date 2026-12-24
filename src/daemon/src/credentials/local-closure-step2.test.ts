import { afterEach, describe, expect, it, vi } from "vitest";
import * as http from "node:http";
import { LOCAL_MACHINE_ID_HEADER } from "@alook/shared";
import { CredentialBroker, startCredentialProxy, type RunningProxy } from "./credential-proxy.js";
import { LocalMachineService } from "../daemon/local-machine-service.js";
import { LocalSelfUploadCache } from "../daemon/local-self-upload-cache.js";
import type { DaemonLocalServices } from "../daemon/local-services.js";
import { WsControlChannel } from "../server/ws-control-channel.js";
import type { HostCommand, WebSocketLike } from "../server/contract.js";

const REAL_KEY = "crk_step2_proxy_key";
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function makeFakeWs(): WebSocketLike {
  return {
    send: vi.fn(),
    close: vi.fn(),
    on: vi.fn(),
  };
}

async function startMockUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void | Promise<void>,
): Promise<{
  url: string;
  seen: Array<{ method: string; path: string; headers: http.IncomingHttpHeaders }>;
  close: () => Promise<void>;
}> {
  const seen: Array<{ method: string; path: string; headers: http.IncomingHttpHeaders }> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method ?? "GET", path: req.url ?? "/", headers: req.headers });
      void handler(req, res, Buffer.concat(chunks));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  cleanups.push(close);
  return { url: `http://127.0.0.1:${addr.port}`, seen, close };
}

function makeStubLocalServices(overrides: Partial<DaemonLocalServices>): DaemonLocalServices {
  return {
    machine: new LocalMachineService({ machineId: overrides.machineId, runtimeReport: [] }),
    pii: {
      filterWithResult: async (_botId, text) => ({ text, triggeredFilters: [] }),
      filterBatchWithResult: async (_botId, texts) => ({ texts: [...texts], triggeredFilters: [] }),
      local: async () => ({ status: "ok", data: { filters: [] } }),
    },
    im: {
      sendExternalReply: async () => ({ ok: false, status: 503, error: "unavailable" }),
    },
    reminders: {
      arm: () => ({ armed: false, reason: "disabled" }),
    },
    memory: {
      commit: () => ({ no: 1, reset: false }),
    },
    selfUploads: new LocalSelfUploadCache(),
    wakeIngress: async () => "accepted",
    ...overrides,
  };
}

describe("Step 2.2: Bot-to-Bot credentialProxy localWakes hook", () => {
  it("attaches X-Alook-Local-Machine-Id, strips spoofed child header, strips localWakes from CLI response, and feeds wakeIngress", async () => {
    const validWake = {
      type: "agent:wake" as const,
      agentId: "bot_peer",
      launchId: "launch_b2b_1",
      config: { runtime: "codex" },
      unreadNotice: {
        kind: "unread_notice" as const,
        channel: "/srv#1000/general",
        latestSeq: 12,
        channelId: "ch_1",
      },
    };
    const invalidControl = { type: "agent:stop", agentId: "bot_peer" };

    const upstream = await startMockUpstream((_req, res) => {
      const payload = JSON.stringify({
        state: "sent",
        message: { channel: "/srv#1000/general", seq: "#12", content: { text: "hello" } },
        deduped: false,
        localWakes: [validWake, invalidControl],
      });
      res.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(payload)),
      });
      res.end(payload);
    });

    const channel = new WsControlChannel({
      url: "ws://127.0.0.1:1/ws",
      webSocketFactory: () => makeFakeWs(),
    });
    const dispatched: HostCommand[] = [];
    channel.onCommand((cmd) => {
      dispatched.push(cmd);
    });

    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const proxy: RunningProxy = await startCredentialProxy(broker, {
      localServices: makeStubLocalServices({
        machineId: "cm_self_b2b",
        wakeIngress: (frame) => channel.ingestLocalWake(frame),
        getWakeCounters: () => channel.getLocalWakeCounters(),
        recordLocalWakeError: () => channel.recordLocalWakeError(),
      }),
    });
    cleanups.push(() => proxy.close());

    const reg = broker.mint("bot_sender", "launch_sender", ["chat:write", "chat:read"], REAL_KEY);
    const res = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${reg.voucher}`,
        "content-type": "application/json",
        [LOCAL_MACHINE_ID_HEADER]: "cm_spoofed_by_child",
      },
      body: JSON.stringify({ channel: "/srv#1000/general", content: { text: "hello" } }),
    });

    expect(res.status).toBe(200);
    const cliBody = (await res.json()) as Record<string, unknown>;
    expect(cliBody.state).toBe("sent");
    expect(cliBody).not.toHaveProperty("localWakes");

    // Upstream received the daemon's own machineId, never the child's spoofed header.
    expect(upstream.seen).toHaveLength(1);
    expect(upstream.seen[0]!.headers[LOCAL_MACHINE_ID_HEADER.toLowerCase()]).toBe("cm_self_b2b");

    // Wait for fire-and-forget wake ingestion to complete.
    await vi.waitFor(() => {
      expect(dispatched).toHaveLength(1);
    });
    expect(dispatched[0]).toMatchObject({ type: "agent:wake", agentId: "bot_peer" });
    expect(channel.getLocalWakeCounters()).toEqual({ localWin: 1, wsWin: 0, localErr: 1 });
  });

  it("omits X-Alook-Local-Machine-Id when localServices.machineId is absent", async () => {
    const upstream = await startMockUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ state: "sent", message: { channel: "/srv#1000/general", seq: "#1" } }));
    });
    const broker = new CredentialBroker({ upstreamBaseUrl: upstream.url });
    const proxy: RunningProxy = await startCredentialProxy(broker);
    cleanups.push(() => proxy.close());

    const reg = broker.mint("bot_sender", "launch_sender", ["chat:write"], REAL_KEY);
    const res = await fetch(`${proxy.url}/api/community/channels/resolve/messages`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${reg.voucher}`,
        "content-type": "application/json",
        [LOCAL_MACHINE_ID_HEADER]: "cm_spoofed",
      },
      body: JSON.stringify({ channel: "/srv#1000/general", content: { text: "hi" } }),
    });
    expect(res.status).toBe(200);
    expect(upstream.seen[0]!.headers[LOCAL_MACHINE_ID_HEADER.toLowerCase()]).toBeUndefined();
  });
});
