import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CredentialBroker, startCredentialProxy } from "../credentials/index.js";
import { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import { createDaemonBotSync } from "../daemon/daemon-bot-sync.js";
import { registerDaemonWsHandlers } from "../daemon/daemon-ws-handlers.js";
import { LocalSelfUploadCache } from "../daemon/local-self-upload-cache.js";
import { createLogger } from "../logger.js";
import type { PiiProxy } from "../pii/proxy.js";
import { PiiStore } from "../pii/store.js";
import type { HostCommand, MachineTunnelReqFrame, MachineTunnelResFrame, ServerApi } from "../server/contract.js";
import { createProxyServerApi } from "../cli/proxy-server-api.js";
import { createDaemonLocalCloneRuntime } from "./daemon-runtime.js";
import { loadOrCreateMachineE2eeKey, sealTunnelReq } from "./e2ee.js";
import { PeerKeyPinStore, TunnelReplayGuard } from "./e2ee-trust.js";

const SAME_HOST_HINT =
  "This machine is on the same physical computer as you — it's the same as your local clones. Use your local group chat (/.local/clones without --machine) instead.";

const tmpDirs: string[] = [];
function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "alook-rem-e2e-"));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

function makePiiStub(secret: string): PiiProxy {
  return {
    filterWithResult: async (_botId, text) => ({
      text,
      triggeredFilters: text.includes(secret) ? [{ id: "f_pii", name: "OwnerSecret" }] : [],
    }),
    filterBatchWithResult: async (_botId, texts) => ({
      texts: [...texts],
      triggeredFilters: texts.some((t) => t.includes(secret)) ? [{ id: "f_pii", name: "OwnerSecret" }] : [],
    }),
    local: async () => ({ revision: 0, plugins: [] }),
  };
}

function makeMockChannel(
  onTunnelRes: (f: MachineTunnelResFrame) => void,
  onTunnelReq: (f: MachineTunnelReqFrame) => Promise<MachineTunnelResFrame | null>,
) {
  const listeners: Array<(cmd: HostCommand) => unknown> = [];
  return {
    onCommand: (cb: (cmd: HostCommand) => unknown) => { listeners.push(cb); },
    onWakeDesiredAdvance: () => {},
    onOpen: () => {},
    reportMachineTunnelRes: (f: MachineTunnelResFrame) => { onTunnelRes(f); return true; },
    sendMachineTunnelReq: (f: MachineTunnelReqFrame) => onTunnelReq(f),
    emit: (cmd: HostCommand) => { for (const cb of listeners) cb(cmd); },
  };
}

function makeFakeDaemonSession(onSend?: (text: string) => void) {
  const queue: Array<Record<string, unknown>> = [];
  let wake: (() => void) | null = null;
  let closed = false;
  const push = (ev: Record<string, unknown>) => { queue.push(ev); wake?.(); wake = null; };
  const handle = (input: string | { text?: string }) => {
    const text = typeof input === "string" ? input : (input?.text ?? "");
    onSend?.(text);
    push({ type: "turn_started" });
    push({ type: "turn_completed" });
    return { status: "accepted" };
  };
  return {
    events: (async function* () {
      while (!closed || queue.length > 0) {
        if (queue.length === 0) await new Promise<void>((r) => { wake = r; });
        while (queue.length > 0) yield queue.shift()!;
      }
    })(),
    start: async (input: string | { text?: string }) => {
      push({ type: "session_started", backendSessionId: `sess_${Math.random().toString(36).slice(2)}` });
      return handle(input);
    },
    send: async (input: string | { text?: string }) => handle(input),
    stop: async () => { closed = true; wake?.(); wake = null; },
    snapshot: () => ({ status: "idle" as const, sessionId: null }),
  } as any;
}

describe("Dual-Daemon & 3-Machine E2EE + PII Real-Protocol E2E", () => {
  it("runs E2EE messages + local PII filtering + standard R2 attachments + stateless beacon restart + 409 recovery + 3-machine isolation + reconnect wipe", async () => {
    const dirA = mkTmp(), dirB = mkTmp(), dirC = mkTmp();
    let keyA = loadOrCreateMachineE2eeKey(path.join(dirA, "e2ee-key-cm_A.json"));
    const keyB = loadOrCreateMachineE2eeKey(path.join(dirB, "e2ee-key-cm_B.json"));
    const keyC = loadOrCreateMachineE2eeKey(path.join(dirC, "e2ee-key-cm_C.json"));

    const r2 = new Map<string, { bytes: Buffer; filename: string; contentType: string; uploaderId: string }>();
    const wireTunnelBodies: string[] = [];
    let attSeq = 0;
    let allowRemoteBot1 = true;
    let bot1Deleted = false;
    let wakeOnlineA = true;
    let tunnelCalls = 0;
    let currentServerTimeMs = Date.now() + 60_000;

    const fpA = "a".repeat(64);
    const fpB = "b".repeat(64);
    const fpC = "c".repeat(64);
    const machineMeta: Record<string, { pub: string; hostFingerprint: string }> = {
      cm_A: { pub: keyA.pubKeyB64Url, hostFingerprint: fpA },
      cm_A2: { pub: loadOrCreateMachineE2eeKey().pubKeyB64Url, hostFingerprint: fpA },
      cm_B: { pub: keyB.pubKeyB64Url, hostFingerprint: fpB },
      cm_C: { pub: keyC.pubKeyB64Url, hostFingerprint: fpC },
    };
    const dispatchToMachine = new Map<string, (req: MachineTunnelReqFrame) => Promise<MachineTunnelResFrame>>();

    const cloudServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks);

      const mInfo = url.pathname.match(/^\/api\/community\/machines\/(cm_[^/]+)$/);
      if (mInfo && req.method === "GET") {
        const meta = machineMeta[mInfo[1]!];
        if (!meta) { res.writeHead(404).end(JSON.stringify({ error: "not found" })); return; }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          machineId: mInfo[1], status: "online", backends: [], e2eePubKey: meta.pub, hostFingerprint: meta.hostFingerprint,
        }));
        return;
      }

      if (url.pathname === "/api/community/daemon/bots" && req.method === "GET") {
        const allowed = !bot1Deleted && allowRemoteBot1 ? ["bot_main_1", "bot_main_2"] : ["bot_main_2"];
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          bots: [], allowedRemoteBotIds: allowed, serverTimeMs: currentServerTimeMs,
        }));
        return;
      }

      const tun = url.pathname.match(/^\/api\/community\/machines\/(cm_[^/]+)\/local-clones\/tunnel$/);
      if (tun && req.method === "POST") {
        tunnelCalls++;
        const targetId = tun[1]!;
        const parsed = JSON.parse(rawBody.toString("utf8")) as { requestId: string; envelope: any };
        wireTunnelBodies.push(rawBody.toString("utf8"));
        const agentId = String(req.headers[brokerA.headerNames.agentId.toLowerCase()] ?? "bot_main_1");
        if (agentId === "bot_main_1" && (!allowRemoteBot1 || bot1Deleted)) {
          res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "disabled", code: "REMOTE_MACHINES_DISABLED" }));
          return;
        }
        const handler = dispatchToMachine.get(targetId);
        if (!handler) { res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "offline", code: "MACHINE_OFFLINE" })); return; }
        const frame: MachineTunnelReqFrame = {
          type: "machine:tunnel_req", requestId: parsed.requestId, kind: "rpc", agentId,
          sourceMachineId: "cm_A", sourcePubKey: keyA.pubKeyB64Url, envelope: parsed.envelope,
          mainBot: { botId: agentId, handle: agentId === "bot_main_1" ? "Elwira#8700" : "Nova#9001", name: agentId === "bot_main_1" ? "Elwira" : "Nova", ownerHandle: "gus#1813", authorizedAt: Date.now() },
        };
        const out = await handler(frame);
        wireTunnelBodies.push(JSON.stringify(out));
        res.writeHead(out.status, { "content-type": "application/json" }).end(JSON.stringify(out));
        return;
      }

      if ((url.pathname === "/api/community/channels/resolve/attachments" || url.pathname === "/api/community/machines/self/local-clones/attachments") && req.method === "POST") {
        const ct = String(req.headers["content-type"] ?? "");
        const bMatch = ct.match(/boundary=([^\s;]+)/i);
        let fileBytes = rawBody;
        let filename = "attachment";
        let fileContentType = "application/octet-stream";
        if (bMatch) {
          const text = rawBody.toString("latin1");
          const idx = text.indexOf("\r\n\r\n");
          const endIdx = text.lastIndexOf(`\r\n--${bMatch[1]}`);
          const headerBlock = text.slice(0, idx);
          const fnM = headerBlock.match(/filename="([^"]+)"/);
          const ctM = headerBlock.match(/content-type:\s*([^\r\n]+)/i);
          if (fnM) filename = fnM[1]!;
          if (ctM) fileContentType = ctM[1]!.trim();
          fileBytes = rawBody.subarray(idx + 4, endIdx);
        }
        const id = `att_${++attSeq}`;
        const uploaderId = String(req.headers["x-alook-remote-bot-id"] ?? req.headers[brokerA.headerNames.agentId.toLowerCase()] ?? "bot_main_1");
        r2.set(id, { bytes: Buffer.from(fileBytes), filename, contentType: fileContentType, uploaderId });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, filename, contentType: fileContentType, size: fileBytes.byteLength }));
        return;
      }

      const dl = url.pathname.match(/^\/api\/community\/(?:channels\/resolve|machines\/self\/local-clones)\/attachments\/([^/]+)$/);
      if (dl && req.method === "GET") {
        const entry = r2.get(dl[1]!);
        if (!entry) { res.writeHead(404).end(JSON.stringify({ error: "not found" })); return; }
        res.writeHead(200, {
          "content-type": entry.contentType,
          "x-alook-filename": encodeURIComponent(entry.filename),
          "content-length": String(entry.bytes.byteLength),
        }).end(entry.bytes);
        return;
      }

      res.writeHead(404).end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((r) => cloudServer.listen(0, "127.0.0.1", () => r()));
    const cloudUrl = `http://127.0.0.1:${(cloudServer.address() as { port: number }).port}`;

    const wakeDeliveriesA: Array<{ agentId: string; text: string }> = [];
    const brokerA = new CredentialBroker({ upstreamBaseUrl: cloudUrl });
    const brokerB = new CredentialBroker({ upstreamBaseUrl: cloudUrl });
    const brokerC = new CredentialBroker({ upstreamBaseUrl: cloudUrl });
    const selfUploadsA = new LocalSelfUploadCache();
    const selfUploadsB = new LocalSelfUploadCache();
    const selfUploadsC = new LocalSelfUploadCache();
    const piiA = makePiiStub("PII_SECRET_A");
    const piiB = makePiiStub("PII_SECRET_B");
    const machineRuntime = {
      getRuntime: (id: string) => (id === "claude-code" ? { id: "claude-code", status: "healthy" as const } : undefined),
      listRuntimes: () => [{ id: "claude-code", status: "healthy" as const }],
    };

    const mainBotsA = new Map([
      ["bot_main_1", { name: "Elwira", discriminator: "8700", runtime: "claude-code", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0, description: "", ownerName: "gus", ownerDiscriminator: "1813" }],
      ["bot_main_2", { name: "Nova", discriminator: "9001", runtime: "claude-code", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0, description: "", ownerName: "gus", ownerDiscriminator: "1813" }],
    ]);
    const lcA = createDaemonLocalCloneRuntime({
      stateRootDir: dirA, selfMachineId: "cm_A", e2eeKey: keyA, selfUploads: selfUploadsA, broker: brokerA, machineService: machineRuntime,
      capabilities: ["read", "send", "attach"], agentCliPath: undefined, workdirFor: () => dirA,
      daemonSessionFactory: async () => makeFakeDaemonSession(),
      getBot: (id) => mainBotsA.get(id), getEnrolledKey: () => "crk_A",
      deliverLocalMessage: async (agentId: string, msg: { text: string }) => { wakeDeliveriesA.push({ agentId, text: msg.text }); return true; },
      getManager: () => null, log: createLogger({ header: "A" }),
    });

    const cloneSessionsB = new Map<string, { api: ServerApi; standingPrompt: string; prompts: string[]; token: string; proxyUrl: string }>();
    const makeRemoteNode = (
      machineId: string,
      dir: string,
      key: ReturnType<typeof loadOrCreateMachineE2eeKey>,
      selfUploads: LocalSelfUploadCache,
      broker: CredentialBroker,
      captureSessions?: typeof cloneSessionsB,
    ) => {
      const pendingRes = new Map<string, (r: MachineTunnelResFrame) => void>();
      const ch = makeMockChannel(
        (resFrame) => { const cb = pendingRes.get(resFrame.requestId); pendingRes.delete(resFrame.requestId); cb?.(resFrame); },
        async (reqFrame) => {
          wireTunnelBodies.push(JSON.stringify(reqFrame));
          if (!wakeOnlineA) return { type: "machine:tunnel_res", requestId: reqFrame.requestId, status: 503, code: "MACHINE_OFFLINE", error: "offline" };
          const hA = dispatchToMachine.get("cm_A")!;
          const out = await hA(reqFrame);
          wireTunnelBodies.push(JSON.stringify(out));
          if (out.status === 409 && out.code === "E2EE_KEY_MISMATCH") {
            return { ...out, targetPubKey: machineMeta.cm_A!.pub };
          }
          return out;
        },
      );
      const lc = createDaemonLocalCloneRuntime({
        stateRootDir: dir, selfMachineId: machineId, e2eeKey: key, selfUploads, broker, machineService: machineRuntime,
        capabilities: ["read", "send", "attach"], agentCliPath: undefined, workdirFor: () => dir,
        daemonSessionFactory: async ({ ctx }) => {
          const v = ctx.credentialProxy!.preMintedVoucher!;
          const api = createProxyServerApi({ proxyUrl: ctx.credentialProxy!.proxyUrl, voucher: v.voucher });
          const rec = { api, standingPrompt: ctx.standingPrompt, prompts: [] as string[], token: v.voucher, proxyUrl: ctx.credentialProxy!.proxyUrl };
          captureSessions?.set(v.clone!.cloneHandle, rec);
          return makeFakeDaemonSession((text) => { rec.prompts.push(text); });
        },
        getBot: () => undefined, getEnrolledKey: () => undefined, deliverLocalMessage: async () => false,
        sendMachineTunnelReq: (frame) => ch.sendMachineTunnelReq(frame),
        getManager: () => null, log: createLogger({ header: machineId }),
      });
      registerDaemonWsHandlers({
        opts: { serverUrl: cloudUrl, machineKey: `cmk_${machineId}` },
        channel: ch as any, imConnectorManager: {} as any, workThreads: {} as any, localPiiStore: {} as any,
        inboxAckBeacons: new InboxAckBeaconStore(), selfMachineId: machineId, e2eeKey: key,
        selfSleepScheduler: null, botSync: { getBot: () => undefined, handleBotFrame: () => {} } as any,
        recovery: { deliverLocalMessage: async () => false, bumpServerWakeEpoch: () => {}, bumpLocalMessageEpoch: () => {}, clearInterruptedTurnBestEffort: () => {}, restoreLocalWork: async () => {}, resyncPendingDiagnostics: async () => {} } as any,
        stopSignal: new AbortController().signal, log: createLogger({ header: machineId }), isStopping: () => false,
        getFollowWatchdog: () => null, getLocalClones: () => lc, invalidateAgentUnreadBoundary: () => {}, refreshMachineQuotas: () => {},
      });
      dispatchToMachine.set(machineId, (reqFrame) => new Promise((resolve) => {
        pendingRes.set(reqFrame.requestId, resolve);
        ch.emit(reqFrame);
      }));
      return { lc, ch };
    };

    const nodeB = makeRemoteNode("cm_B", dirB, keyB, selfUploadsB, brokerB, cloneSessionsB);
    const nodeC = makeRemoteNode("cm_C", dirC, keyC, selfUploadsC, brokerC);

    const pendingResA = new Map<string, (r: MachineTunnelResFrame) => void>();
    const wireHostA = (activeKey: ReturnType<typeof loadOrCreateMachineE2eeKey>) => {
      const chA = makeMockChannel(
        (f) => { const cb = pendingResA.get(f.requestId); pendingResA.delete(f.requestId); cb?.(f); },
        async () => null,
      );
      registerDaemonWsHandlers({
        opts: { serverUrl: cloudUrl, machineKey: "cmk_A" },
        channel: chA as any, imConnectorManager: {} as any, workThreads: {} as any, localPiiStore: {} as any,
        inboxAckBeacons: new InboxAckBeaconStore(), selfMachineId: "cm_A", e2eeKey: activeKey,
        selfSleepScheduler: null, botSync: { getBot: (id: string) => mainBotsA.get(id), handleBotFrame: () => {} } as any,
        recovery: {
          deliverLocalMessage: async (agentId: string, msg: { text: string }) => { wakeDeliveriesA.push({ agentId, text: msg.text }); return true; },
          bumpServerWakeEpoch: () => {}, bumpLocalMessageEpoch: () => {}, clearInterruptedTurnBestEffort: () => {}, restoreLocalWork: async () => {}, resyncPendingDiagnostics: async () => {},
        } as any,
        stopSignal: new AbortController().signal, log: createLogger({ header: "A" }), isStopping: () => false,
        getFollowWatchdog: () => null, getLocalClones: () => lcA, invalidateAgentUnreadBoundary: () => {}, refreshMachineQuotas: () => {},
      });
      dispatchToMachine.set("cm_A", (reqFrame) => new Promise((resolve) => {
        pendingResA.set(reqFrame.requestId, resolve);
        chA.emit(reqFrame);
      }));
    };
    wireHostA(keyA);

    const startProxy = (
      broker: CredentialBroker,
      machineId: string,
      hostFingerprint: string,
      lc: ReturnType<typeof createDaemonLocalCloneRuntime>,
      e2eeKey: ReturnType<typeof loadOrCreateMachineE2eeKey>,
      selfUploads: LocalSelfUploadCache,
      pii?: PiiProxy,
    ) =>
      startCredentialProxy(broker, {
        localServices: {
          machineId,
          hostFingerprint,
          machineApiKey: `cmk_${machineId}`,
          clones: lc.runtime,
          selfUploads,
          e2eeKey,
          ...(pii ? { pii } : {}),
        } as any,
      });

    let proxyA = await startProxy(brokerA, "cm_A", fpA, lcA, keyA, selfUploadsA, piiA);
    const proxyB = await startProxy(brokerB, "cm_B", fpB, nodeB.lc, keyB, selfUploadsB, piiB);
    const proxyC = await startProxy(brokerC, "cm_C", fpC, nodeC.lc, keyC, selfUploadsC);
    lcA.setProxyUrl(proxyA.url); nodeB.lc.setProxyUrl(proxyB.url); nodeC.lc.setProxyUrl(proxyC.url);

    const vMain1 = brokerA.mint("bot_main_1", "launch_1", ["read", "send", "attach"], "crk_main_1");
    const vMain2 = brokerA.mint("bot_main_2", "launch_2", ["read", "send"], "crk_main_2");
    const apiMain1 = () => createProxyServerApi({ proxyUrl: proxyA.url, voucher: vMain1.voucher });

    try {
      // 1. Self-machine cm_A stays 100% local (0 tunnel calls!) AND same-host cm_A2 is blocked locally (0 tunnel calls!)
      const selfRes = await fetch(`${proxyA.url}/__alook/local/clones?machine=cm_A`, { headers: { authorization: `Bearer ${vMain1.voucher}` } });
      expect(selfRes.status).toBe(200);
      expect(tunnelCalls).toBe(0);

      const sameHostRes = await fetch(`${proxyA.url}/__alook/local/clones?machine=cm_A2`, { headers: { authorization: `Bearer ${vMain1.voucher}` } });
      expect(sameHostRes.status).toBe(400);
      await expect(sameHostRes.json()).resolves.toMatchObject({ code: "SAME_HOST_FORBIDDEN", hint: SAME_HOST_HINT });
      expect(tunnelCalls).toBe(0);

      // 1b. Local PII gate on cross-machine A -> B (create purpose + message + attachment) while self-machine /.local/clones is untouched!
      const localSelfMsg = await apiMain1().send({ agentId: "bot_main_1", channel: "/.local/clones", content: { text: "local only PII_SECRET_A" } });
      expect(localSelfMsg.state).toBe("sent");

      const piiCreate = await fetch(`${proxyA.url}/__alook/local/clones?machine=cm_B`, {
        method: "POST", headers: { authorization: `Bearer ${vMain1.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ purpose: "Leak PII_SECRET_A" }),
      });
      expect(piiCreate.status).toBe(422);
      await expect(piiCreate.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
      expect(tunnelCalls).toBe(0);

      const piiMsgA = await fetch(`${proxyA.url}/__alook/local/clones/messages`, {
        method: "POST", headers: { authorization: `Bearer ${vMain1.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ channel: "/.local/cm_B", content: { text: "send PII_SECRET_A remotely" } }),
      });
      expect(piiMsgA.status).toBe(422);
      await expect(piiMsgA.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
      expect(tunnelCalls).toBe(0);

      await expect(
        apiMain1().attachmentUpload({
          agentId: "bot_main_1",
          file: { data: new Uint8Array(Buffer.from("file with PII_SECRET_A")), filename: "leak-a.txt", contentType: "text/plain" },
        }),
      ).rejects.toMatchObject({ code: "PII_BLOCKED" });
      expect(r2.size).toBe(0);

      // 2. Create clones on Machine B & Machine C (3-machine isolation) + multi-bot isolation on B
      const cB = await (await fetch(`${proxyA.url}/__alook/local/clones?machine=cm_B`, {
        method: "POST", headers: { authorization: `Bearer ${vMain1.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ purpose: "E2EE_TASK_ON_B" }),
      })).json() as { handle: string; channel: string };
      expect(cB.channel).toBe("/.local/cm_B");
      const cC = await (await fetch(`${proxyA.url}/__alook/local/clones?machine=cm_C`, {
        method: "POST", headers: { authorization: `Bearer ${vMain1.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ purpose: "TASK_ON_C" }),
      })).json() as { handle: string; channel: string };
      expect(cC.channel).toBe("/.local/cm_C");
      const listBot2OnB = await (await fetch(`${proxyA.url}/__alook/local/clones?machine=cm_B`, { headers: { authorization: `Bearer ${vMain2.voucher}` } })).json() as { clones: unknown[] };
      expect(listBot2OnB.clones).toHaveLength(0);

      // 3. Machine A standard attachment upload + send -a <id> to /.local/cm_B -> Machine B clone downloads cleanly!
      const fileFromA = Buffer.from("CONFIG_PAYLOAD_FROM_MACHINE_A");
      const upA = await apiMain1().attachmentUpload({
        agentId: "bot_main_1",
        file: { data: new Uint8Array(fileFromA), filename: "spec-a.txt", contentType: "text/plain" },
      });
      const sendA = await apiMain1().send({
        agentId: "bot_main_1", channel: "/.local/cm_B",
        content: { text: `@${cB.handle} E2EE_PROMPT_A` },
        attachments: [upA.id],
      });
      expect(sendA.state).toBe("sent");
      await new Promise((r) => setTimeout(r, 80));
      const sessB = cloneSessionsB.get(cB.handle)!;
      expect(sessB).toBeDefined();
      expect(sessB.standingPrompt).toContain("/.local/cm_B");
      expect(sessB.prompts[0]).toContain("E2EE_PROMPT_A");

      const histOnB = await sessB.api.read({ agentId: "bot_main_1", channel: "/.local/cm_B" });
      const attOnB = histOnB.items.at(-1)!.content.attachments![0]!;
      expect(attOnB.filename).toBe("spec-a.txt");
      const dlPathB = path.join(dirB, "from-a.txt");
      const dlB = await sessB.api.attachmentDownload({ agentId: "bot_main_1", id: attOnB.id, destPath: dlPathB });
      expect(dlB.filename).toBe("spec-a.txt");
      expect(fs.readFileSync(dlPathB)).toEqual(fileFromA);

      // Machine B clone cloud GET blocked 403 clone_read_only
      const cloudBlock = await fetch(`${proxyB.url}/api/community/servers`, { headers: { authorization: `Bearer ${sessB.token}` } });
      expect(cloudBlock.status).toBe(403);

      // 3b. Local PII gate on Machine B -> A (message + attachment upload blocked before write/wake/R2!)
      const piiMsgB = await fetch(`${proxyB.url}/__alook/local/clones/messages`, {
        method: "POST", headers: { authorization: `Bearer ${sessB.token}`, "content-type": "application/json" },
        body: JSON.stringify({ channel: "/.local/cm_B", content: { text: "returning PII_SECRET_B" } }),
      });
      expect(piiMsgB.status).toBe(422);
      await expect(piiMsgB.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
      expect(wakeDeliveriesA).toHaveLength(0);

      const r2CountBefore = r2.size;
      await expect(
        sessB.api.attachmentUpload({
          agentId: "bot_main_1",
          file: { data: new Uint8Array(Buffer.from("secret PII_SECRET_B")), filename: "leak-b.txt", contentType: "text/plain" },
        }),
      ).rejects.toMatchObject({ code: "PII_BLOCKED" });
      expect(r2.size).toBe(r2CountBefore);

      // 4. Machine B clone clean upload + send -a <id> to /.local/cm_B -> wakes A -> A downloads cleanly!
      const fileFromB = Buffer.from("REPORT_PAYLOAD_FROM_MACHINE_B");
      const upB = await sessB.api.attachmentUpload({
        agentId: "bot_main_1",
        file: { data: new Uint8Array(fileFromB), filename: "report-b.log", contentType: "text/plain" },
      });
      await sessB.api.send({ agentId: "bot_main_1", channel: "/.local/cm_B", content: { text: "E2EE_REPLY_FROM_B" }, attachments: [upB.id] });
      await new Promise((r) => setTimeout(r, 80));

      expect(wakeDeliveriesA.length).toBeGreaterThanOrEqual(1);
      const wakeText = wakeDeliveriesA.at(-1)!.text;
      expect(wakeText).toContain("E2EE_REPLY_FROM_B");
      const beaconMatch = wakeText.match(/\[ack:(cm_B:r[0-9a-f]{3})\]/i);
      expect(beaconMatch).not.toBeNull();
      const statelessBeacon = beaconMatch![1]!;

      const dlPathA = path.join(dirA, "from-b.log");
      const dlA = await apiMain1().attachmentDownload({ agentId: "bot_main_1", id: upB.id, destPath: dlPathA });
      expect(dlA.filename).toBe("report-b.log");
      expect(fs.readFileSync(dlPathA)).toEqual(fileFromB);

      // 5. E2EE confidentiality proof for messages & clone purposes over cloud tunnel wire
      const allWire = wireTunnelBodies.join("\n");
      expect(allWire).not.toContain("E2EE_TASK_ON_B");
      expect(allWire).not.toContain("E2EE_PROMPT_A");
      expect(allWire).not.toContain("E2EE_REPLY_FROM_B");

      // 6. Machine A RESTARTS -> stateless cm_B:rxxx beacon STILL acks!
      await proxyA.close();
      proxyA = await startProxy(brokerA, "cm_A", fpA, lcA, keyA, selfUploadsA, piiA);
      const pulledRestart = await apiMain1().inboxPull({ agentId: "bot_main_1", ack: statelessBeacon });
      expect(pulledRestart.ackApplied?.some((c) => c.channel === "/.local/cm_B")).toBe(true);
      await new Promise((r) => setTimeout(r, 350));

      // 7. Offline wake -> delivery fails (does NOT commit) -> 409 alignment deadlock -> recovered via --ack /.local/cm_B!
      wakeOnlineA = false;
      await sessB.api.send({ agentId: "bot_main_1", channel: "/.local/cm_B", content: { text: "MISSED_WHILE_A_OFFLINE" } });
      await new Promise((r) => setTimeout(r, 80));
      wakeOnlineA = true;
      await expect(apiMain1().send({ agentId: "bot_main_1", channel: "/.local/cm_B", content: { text: "blind send" } }))
        .rejects.toMatchObject({ status: 409, code: "channel_not_aligned", hint: expect.stringContaining("alook inbox pull --ack /.local/cm_B") });
      const recovered = await apiMain1().inboxPull({ agentId: "bot_main_1", ack: "/.local/cm_B" });
      expect(recovered.messages.some((m) => m.content.text === "MISSED_WHILE_A_OFFLINE")).toBe(true);
      await new Promise((r) => setTimeout(r, 350));
      const afterRecover = await apiMain1().send({ agentId: "bot_main_1", channel: "/.local/cm_B", content: { text: "aligned now" } });
      expect(afterRecover.state).toBe("sent");

      // 8. Anti-spoofing + canonical ackBeaconId (P2-1)
      const badAad = { src: "cm_B", dst: "cm_A", agentId: "bot_main_1", requestId: "spoof_1", kind: "wake" as const };
      const { envelope: spoofEnv } = sealTunnelReq(keyB, keyA.pubKeyB64Url, badAad, {
        channel: "/.local/cm_B",
        messages: [{ seq: "#99", channel: "/.local/cm_B", sender: "@gus#1813", content: { text: "forged owner" }, time: new Date().toISOString() }],
        hasMore: false, ackBeaconId: "cm_B:r999",
      });
      const beforeSpoofCount = wakeDeliveriesA.length;
      await dispatchToMachine.get("cm_A")!({
        type: "machine:tunnel_req", requestId: "spoof_1", kind: "wake", agentId: "bot_main_1",
        sourceMachineId: "cm_B", sourcePubKey: keyB.pubKeyB64Url, envelope: spoofEnv,
      });
      expect(wakeDeliveriesA.length).toBe(beforeSpoofCount);

      const badBeaconAad = { src: "cm_B", dst: "cm_A", agentId: "bot_main_1", requestId: "spoof_2", kind: "wake" as const };
      const { envelope: badBeaconEnv } = sealTunnelReq(keyB, keyA.pubKeyB64Url, badBeaconAad, {
        channel: "/.local/cm_B",
        messages: [{ seq: "#100", channel: "/.local/cm_B", sender: `@${cB.handle}`, content: { text: "forged beacon" }, time: new Date().toISOString() }],
        hasMore: false, ackBeaconId: "cm_C:r999",
      });
      await dispatchToMachine.get("cm_A")!({
        type: "machine:tunnel_req", requestId: "spoof_2", kind: "wake", agentId: "bot_main_1",
        sourceMachineId: "cm_B", sourcePubKey: keyB.pubKeyB64Url, envelope: badBeaconEnv,
      });
      expect(wakeDeliveriesA.length).toBe(beforeSpoofCount);

      const badReplyAad = { src: "cm_B", dst: "cm_A", agentId: "bot_main_1", requestId: "spoof_reply", kind: "wake" as const };
      const { envelope: badReplyEnv } = sealTunnelReq(keyB, keyA.pubKeyB64Url, badReplyAad, {
        channel: "/.local/cm_B",
        messages: [{
          seq: "#102",
          channel: "/.local/cm_B",
          sender: `@${cB.handle}`,
          content: { text: "forged replyTo sender", replyTo: { seq: "#1", sender: "@evil#9999" } },
          time: new Date().toISOString(),
        }],
        hasMore: false,
        ackBeaconId: "cm_B:r997",
      });
      await dispatchToMachine.get("cm_A")!({
        type: "machine:tunnel_req", requestId: "spoof_reply", kind: "wake", agentId: "bot_main_1",
        sourceMachineId: "cm_B", sourcePubKey: keyB.pubKeyB64Url, envelope: badReplyEnv,
      });
      expect(wakeDeliveriesA.length).toBe(beforeSpoofCount);

      const unknownBotRes = await dispatchToMachine.get("cm_A")!({
        type: "machine:tunnel_req", requestId: "spoof_3", kind: "wake", agentId: "bot_not_on_A",
        sourceMachineId: "cm_B", sourcePubKey: keyB.pubKeyB64Url, envelope: spoofEnv,
      });
      expect(unknownBotRes).toMatchObject({ status: 404, code: "BOT_NOT_FOUND" });

      // Canonicalized ackBeaconId strips whitespace/newlines and normalizes hex suffix
      const canonAad = { src: "cm_B", dst: "cm_A", agentId: "bot_main_1", requestId: "canon_1", kind: "wake" as const };
      const { envelope: canonEnv } = sealTunnelReq(keyB, keyA.pubKeyB64Url, canonAad, {
        channel: "/.local/cm_B",
        messages: [{ seq: "#101", channel: "/.local/cm_B", sender: `@${cB.handle}`, content: { text: "canon check" }, time: new Date().toISOString() }],
        hasMore: false, ackBeaconId: "\n cm_B:RA3F \n",
      });
      await dispatchToMachine.get("cm_A")!({
        type: "machine:tunnel_req", requestId: "canon_1", kind: "wake", agentId: "bot_main_1",
        sourceMachineId: "cm_B", sourcePubKey: keyB.pubKeyB64Url, envelope: canonEnv,
      });
      expect(wakeDeliveriesA.at(-1)!.text).toContain("[ack:cm_B:ra3f]");
      expect(wakeDeliveriesA.at(-1)!.text).not.toContain("[ack:\n");

      // 8b. Machine A key rotation WITHOUT teardown/re-trust -> Machine B wake FAILS CLOSED (no 409 silent key overwrite / retry!)
      const rotatedKeyA = loadOrCreateMachineE2eeKey();
      keyA = rotatedKeyA;
      machineMeta.cm_A!.pub = rotatedKeyA.pubKeyB64Url;
      wireHostA(rotatedKeyA);
      await proxyA.close();
      proxyA = await startProxy(brokerA, "cm_A", fpA, lcA, rotatedKeyA, selfUploadsA, piiA);
      const remoteMetaPathB = path.join(dirB, "local-clones", "bot_main_1.remote.json");
      const metaBeforeRotate = JSON.parse(fs.readFileSync(remoteMetaPathB, "utf8")) as { sourcePubKey: string };
      const countBeforeRotate = wakeDeliveriesA.length;
      await sessB.api.send({ agentId: "bot_main_1", channel: "/.local/cm_B", content: { text: "AFTER_KEY_ROTATION_BLOCKED" } });
      await new Promise((r) => setTimeout(r, 120));
      expect(wakeDeliveriesA.length).toBe(countBeforeRotate);
      const metaAfterRotate = JSON.parse(fs.readFileSync(remoteMetaPathB, "utf8")) as { sourcePubKey: string };
      expect(metaAfterRotate.sourcePubKey).toBe(metaBeforeRotate.sourcePubKey);

      // Inbound RPC from rotated Machine A while Machine B still pins old key -> rejected 403 E2EE_KEY_PIN_MISMATCH
      const pinnedRpcRes = await fetch(`${proxyA.url}/__alook/local/clones?machine=cm_B`, {
        headers: { authorization: `Bearer ${vMain1.voucher}` },
      });
      expect(pinnedRpcRes.status).toBe(403);
      await expect(pinnedRpcRes.json()).resolves.toMatchObject({ code: "E2EE_KEY_PIN_MISMATCH" });

      // Explicit pin reset via teardownRemoteAgent allows clean re-trust with rotated Machine A key
      expect(await nodeB.lc.teardownRemoteAgent("bot_main_1")).toBe(true);
      lcA.resetPeerPin("bot_main_1", "cm_B");
      const reTrustCreate = await fetch(`${proxyA.url}/__alook/local/clones?machine=cm_B`, {
        method: "POST",
        headers: { authorization: `Bearer ${vMain1.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ purpose: "RETRUSTED_AFTER_ROTATION" }),
      });
      expect(reTrustCreate.status).toBe(200);
      const cB2 = (await reTrustCreate.json()) as { handle: string };

      // 9. Delete + Recover clone on Machine B
      const delRes = await fetch(`${proxyA.url}/__alook/local/clones/${encodeURIComponent(cB2.handle)}?machine=cm_B`, { method: "DELETE", headers: { authorization: `Bearer ${vMain1.voucher}` } });
      expect(delRes.status).toBe(200);
      const recRes = await fetch(`${proxyA.url}/__alook/local/clones/${encodeURIComponent(cB2.handle)}/recover?machine=cm_B`, { method: "POST", headers: { authorization: `Bearer ${vMain1.voucher}` } });
      expect(recRes.status).toBe(200);

      // 10. Offline-machine reconnect convergence using serverTimeMs
      allowRemoteBot1 = false;
      currentServerTimeMs = Date.now() + 300_000;
      const botSyncB = createDaemonBotSync({
        serverUrl: cloudUrl, machineKey: "cmk_cm_B", stopSignal: new AbortController().signal,
        log: createLogger({ header: "syncB" }), timeline: { pendingIdleResetEvents: () => [] } as any,
        isStopping: () => false, getBroker: () => brokerB, getLocalClones: () => nodeB.lc,
        getManager: () => null, getChannel: () => null, invalidateAgentUnreadBoundary: () => {},
      });
      expect(nodeB.lc.listRemoteAgentIds()).toContain("bot_main_1");
      expect(await botSyncB.coldStartWarmup()).toBe(true);
      expect(nodeB.lc.listRemoteAgentIds()).not.toContain("bot_main_1");
      expect(() => nodeB.lc.runtime.listActiveClones("bot_main_1")).toThrow(/not ready/);
      expect(fs.existsSync(path.join(dirB, "local-clones", "bot_main_1.remote.json"))).toBe(false);
    } finally {
      await proxyA.close(); await proxyB.close(); await proxyC.close();
      await lcA.runtime.closeAll(); await nodeB.lc.runtime.closeAll(); await nodeC.lc.runtime.closeAll();
      await new Promise<void>((r) => cloudServer.close(() => r()));
    }
  });

  it("syncs owner custom PII rules E2EE-only from Machine A to Machine B and fails closed on unsynced remote agents", async () => {
    const dirA = mkTmp(), dirB = mkTmp();
    const keyA = loadOrCreateMachineE2eeKey(path.join(dirA, "e2ee-key-cm_A.json"));
    const keyB = loadOrCreateMachineE2eeKey(path.join(dirB, "e2ee-key-cm_B.json"));
    const piiStoreA = new PiiStore(path.join(dirA, "pii"));
    const piiStoreB = new PiiStore(path.join(dirB, "pii"));
    const pinStoreA = new PeerKeyPinStore(path.join(dirA, "local-clones", "peer-key-pins.json"));
    const pinStoreB = new PeerKeyPinStore(path.join(dirB, "local-clones", "peer-key-pins.json"));
    const replayB = new TunnelReplayGuard(path.join(dirB, "local-clones", "tunnel-replay-cache.json"));

    const customSecret = "ACME_CUSTOM_REDLINE_9482";
    await piiStoreA.local("bot_1", {
      action: "add",
      name: "AcmeRedline",
      description: "Blocks internal Acme project secret",
      source: `export default (text: string): boolean => text.includes("${customSecret}");`,
    });

    const wirePayloads: string[] = [];
    const r2Uploads: string[] = [];
    const machineMeta: Record<string, { pub: string; hostFingerprint: string }> = {
      cm_A: { pub: keyA.pubKeyB64Url, hostFingerprint: "a".repeat(64) },
      cm_B: { pub: keyB.pubKeyB64Url, hostFingerprint: "b".repeat(64) },
    };
    let lcBRef: ReturnType<typeof createDaemonLocalCloneRuntime> | null = null;

    const cloudServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const rawBody = Buffer.concat(chunks);
      const mInfo = url.pathname.match(/^\/api\/community\/machines\/(cm_[^/]+)$/);
      if (mInfo && req.method === "GET") {
        const meta = machineMeta[mInfo[1]!];
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          machineId: mInfo[1], status: "online", backends: [], e2eePubKey: meta!.pub, hostFingerprint: meta!.hostFingerprint,
        }));
        return;
      }
      if (url.pathname === "/api/community/machines/cm_B/local-clones/tunnel" && req.method === "POST") {
        wirePayloads.push(rawBody.toString("utf8"));
        const parsed = JSON.parse(rawBody.toString("utf8")) as { requestId: string; envelope: any };
        const out = await lcBRef!.handleTunnelReq({
          type: "machine:tunnel_req",
          requestId: parsed.requestId,
          kind: "rpc",
          agentId: "bot_1",
          sourceMachineId: "cm_A",
          sourcePubKey: keyA.pubKeyB64Url,
          envelope: parsed.envelope,
          mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", ownerHandle: "gus#1813", authorizedAt: Date.now() },
        });
        res.writeHead(out.status, { "content-type": "application/json" }).end(JSON.stringify(out));
        return;
      }
      if (url.pathname === "/api/community/machines/self/local-clones/attachments" && req.method === "POST") {
        r2Uploads.push(rawBody.toString("utf8"));
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          id: `att_${r2Uploads.length}`, filename: "clean.txt", contentType: "text/plain", size: 5,
        }));
        return;
      }
      res.writeHead(404).end(JSON.stringify({ error: "not found" }));
    });
    await new Promise<void>((r) => cloudServer.listen(0, "127.0.0.1", () => r()));
    const cloudUrl = `http://127.0.0.1:${(cloudServer.address() as { port: number }).port}`;

    const brokerA = new CredentialBroker({ upstreamBaseUrl: cloudUrl });
    const brokerB = new CredentialBroker({ upstreamBaseUrl: cloudUrl });
    const machineRuntime = {
      getRuntime: () => ({ id: "claude-code", status: "healthy" as const }),
      listRuntimes: () => [{ id: "claude-code", status: "healthy" as const }],
    };
    const lcA = createDaemonLocalCloneRuntime({
      stateRootDir: dirA, selfMachineId: "cm_A", e2eeKey: keyA, peerKeyPinStore: pinStoreA,
      piiProxy: piiStoreA, broker: brokerA, machineService: machineRuntime,
      capabilities: ["read", "send", "attach"], agentCliPath: undefined, workdirFor: () => dirA,
      daemonSessionFactory: async () => makeFakeDaemonSession(),
      getBot: (id) => id === "bot_1" ? { name: "Elwira", discriminator: "8700", runtime: "claude-code", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0 } : undefined,
      getEnrolledKey: () => "crk_A", deliverLocalMessage: async () => true, getManager: () => null,
      log: createLogger({ header: "pii-sync-A" }),
    });
    const lcB = createDaemonLocalCloneRuntime({
      stateRootDir: dirB, selfMachineId: "cm_B", e2eeKey: keyB, peerKeyPinStore: pinStoreB, replayGuard: replayB,
      piiProxy: piiStoreB, broker: brokerB, machineService: machineRuntime,
      capabilities: ["read", "send", "attach"], agentCliPath: undefined, workdirFor: () => dirB,
      daemonSessionFactory: async () => makeFakeDaemonSession(),
      getBot: () => undefined, getEnrolledKey: () => undefined, deliverLocalMessage: async () => false,
      getManager: () => null, log: createLogger({ header: "pii-sync-B" }),
    });
    lcBRef = lcB;
    const proxyA = await startCredentialProxy(brokerA, {
      localServices: {
        machineId: "cm_A", hostFingerprint: "a".repeat(64), machineApiKey: "cmk_A",
        clones: lcA.runtime, e2eeKey: keyA, peerKeyPinStore: pinStoreA, pii: piiStoreA,
      } as any,
    });
    const proxyB = await startCredentialProxy(brokerB, {
      localServices: {
        machineId: "cm_B", hostFingerprint: "b".repeat(64), machineApiKey: "cmk_B",
        clones: lcB.runtime, e2eeKey: keyB, peerKeyPinStore: pinStoreB, pii: piiStoreB,
      } as any,
    });
    lcA.setProxyUrl(proxyA.url);
    lcB.setProxyUrl(proxyB.url);

    try {
      // 1. Before any sync for bot_unsynced, Machine B remote clone FAILS CLOSED on uploads & cross-machine messages (422 PII_CONFIG_UNAVAILABLE)
      const unsyncedVoucher = brokerB.mintClone("bot_unsynced", "Ghost#0001#1111", "", ["read", "send", "attach"], { remoteLocalOnly: true });
      const unsyncedForm = new FormData();
      unsyncedForm.append("file", new Blob(["totally clean content"], { type: "text/plain" }), "clean.txt");
      const unsyncedUpload = await fetch(`${proxyB.url}/api/community/channels/resolve/attachments`, {
        method: "POST", headers: { authorization: `Bearer ${unsyncedVoucher.voucher}` }, body: unsyncedForm,
      });
      expect(unsyncedUpload.status).toBe(422);
      await expect(unsyncedUpload.json()).resolves.toMatchObject({ code: "PII_CONFIG_UNAVAILABLE" });
      expect(r2Uploads).toHaveLength(0);

      const unsyncedMsg = await fetch(`${proxyB.url}/__alook/local/clones/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${unsyncedVoucher.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ channel: "/.local/cm_B", content: { text: "clean message" } }),
      });
      expect(unsyncedMsg.status).toBe(422);
      await expect(unsyncedMsg.json()).resolves.toMatchObject({ code: "PII_CONFIG_UNAVAILABLE" });

      // 2. Machine A creates clone on Machine B -> carries custom PII pipeline inside E2EE envelope (never plaintext on wire!)
      const vMain = brokerA.mint("bot_1", "launch_pii", ["read", "send", "attach"], "crk_A");
      const createdRes = await fetch(`${proxyA.url}/__alook/local/clones?machine=cm_B`, {
        method: "POST",
        headers: { authorization: `Bearer ${vMain.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ purpose: "Run checks" }),
      });
      expect(createdRes.status).toBe(200);
      const created = (await createdRes.json()) as { handle: string };
      expect(wirePayloads.join("\n")).not.toContain(customSecret);
      expect(wirePayloads.join("\n")).not.toContain("AcmeRedline");
      expect(piiStoreB.hasSyncedPipeline("bot_1")).toBe(true);

      // 3. Machine B enforces synced custom PII rule on both cross-machine messages and attachment uploads!
      const cloneVoucher = brokerB.mintClone("bot_1", created.handle, "", ["read", "send", "attach"], { remoteLocalOnly: true });
      const blockedMsg = await fetch(`${proxyB.url}/__alook/local/clones/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${cloneVoucher.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ channel: "/.local/cm_B", content: { text: `leak ${customSecret}` } }),
      });
      expect(blockedMsg.status).toBe(422);
      await expect(blockedMsg.json()).resolves.toMatchObject({
        code: "PII_BLOCKED",
        triggeredFilters: [{ name: "AcmeRedline" }],
      });

      const blockedForm = new FormData();
      blockedForm.append("file", new Blob([`report: ${customSecret}`], { type: "text/plain" }), "report.txt");
      const blockedUpload = await fetch(`${proxyB.url}/api/community/channels/resolve/attachments`, {
        method: "POST", headers: { authorization: `Bearer ${cloneVoucher.voucher}` }, body: blockedForm,
      });
      expect(blockedUpload.status).toBe(422);
      await expect(blockedUpload.json()).resolves.toMatchObject({
        code: "PII_BLOCKED",
        triggeredFilters: [{ name: "AcmeRedline" }],
      });
      expect(r2Uploads).toHaveLength(0);

      // Clean upload & clean message succeed
      const okForm = new FormData();
      okForm.append("file", new Blob(["all clear"], { type: "text/plain" }), "ok.txt");
      const okUpload = await fetch(`${proxyB.url}/api/community/channels/resolve/attachments`, {
        method: "POST", headers: { authorization: `Bearer ${cloneVoucher.voucher}` }, body: okForm,
      });
      expect(okUpload.status).toBe(200);
      expect(r2Uploads).toHaveLength(1);

      // 4. Teardown clears synced PII snapshot on Machine B so subsequent uploads fail closed again
      expect(await lcB.teardownRemoteAgent("bot_1")).toBe(true);
      expect(piiStoreB.hasSyncedPipeline("bot_1")).toBe(false);
    } finally {
      await proxyA.close();
      await proxyB.close();
      await lcA.runtime.closeAll();
      await lcB.runtime.closeAll();
      await piiStoreA.close();
      await piiStoreB.close();
      await new Promise<void>((r) => cloudServer.close(() => r()));
    }
  });
});
