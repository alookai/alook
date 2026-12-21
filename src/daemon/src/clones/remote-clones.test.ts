import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withTransientMutationRetry } from "../cli/transient-mutation-retry.js";
import { CredentialBroker, startCredentialProxy } from "../credentials/index.js";
import { createUpstreamFetch } from "../credentials/proxy-attachment-transport.js";
import { createLogger } from "../logger.js";
import type { PiiProxy } from "../pii/proxy.js";
import {
  E2eeEnvelopeSchema,
  LOCAL_CLONES_MAX_TEXT_BYTES,
  REMOTE_TUNNEL_MAX_BYTES,
  RemoteLocalCloneWireMessageSchema,
} from "@alook/shared";
import { LocalSelfUploadCache } from "../daemon/local-self-upload-cache.js";
import { InboxAckBeaconStore } from "../credentials/inbox-ack-beacon-store.js";
import { registerDaemonWsHandlers } from "../daemon/daemon-ws-handlers.js";
import { createRemoteTunnelClient } from "../credentials/proxy-remote-tunnel.js";
import { createDaemonLocalCloneRuntime } from "./daemon-runtime.js";
import {
  loadOrCreateMachineE2eeKey,
  openTunnelReq,
  openTunnelRes,
  sealTunnelReq,
  sealTunnelRes,
} from "./e2ee.js";
import { E2EE_MAX_CLOCK_SKEW_MS, PeerKeyPinStore, TunnelReplayGuard } from "./e2ee-trust.js";

const tmpDirs: string[] = [];
function mkTmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "alook-rem-unit-"));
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
      triggeredFilters: text.includes(secret) ? [{ id: "f1", name: "SecretGuard" }] : [],
    }),
    filterBatchWithResult: async (_botId, texts) => ({
      texts: [...texts],
      triggeredFilters: texts.some((t) => t.includes(secret)) ? [{ id: "f1", name: "SecretGuard" }] : [],
    }),
    local: async () => ({ revision: 0, plugins: [] }),
  };
}

describe("E2EE tunnel crypto", () => {
  it("persists X25519 key with 0600, roundtrips req/res, and rejects tamper, wrong-key, AAD, low-order, and truncated/flipped tags", () => {
    const dir = mkTmp();
    const keyFile = path.join(dir, "e2ee-key.json");
    const kA = loadOrCreateMachineE2eeKey(keyFile);
    const kA2 = loadOrCreateMachineE2eeKey(keyFile);
    expect(kA2.pubKeyB64Url).toBe(kA.pubKeyB64Url);
    if (process.platform !== "win32") {
      expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);
    }

    const kB = loadOrCreateMachineE2eeKey();
    const kC = loadOrCreateMachineE2eeKey();
    const aad = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "req_1", kind: "rpc" as const };
    const { envelope, resKey } = sealTunnelReq(kA, kB.pubKeyB64Url, aad, { secret: "hello" });

    // Roundtrip succeeds
    const opened = openTunnelReq<{ secret: string }>(kB, kA.pubKeyB64Url, aad, envelope);
    expect(opened.payload).toEqual({ secret: "hello" });

    // Wrong peer pubkey / wrong recipient key / tampered ct / AAD mismatch all throw
    expect(() => openTunnelReq(kB, kC.pubKeyB64Url, aad, envelope)).toThrow();
    expect(() => openTunnelReq(kC, kA.pubKeyB64Url, aad, envelope)).toThrow();
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, { ...aad, agentId: "bot_2" }, envelope)).toThrow();
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, { ...aad, kind: "wake" }, envelope)).toThrow();
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, { ...envelope, ct: envelope.ct.slice(0, -2) + "AA" })).toThrow();

    // Response roundtrip + tamper rejection
    const resEnv = sealTunnelRes(opened.resKey, kB.pubKeyB64Url, aad, { ok: true });
    expect(openTunnelRes<{ ok: boolean }>(resKey, aad, resEnv)).toEqual({ ok: true });
    expect(() => openTunnelRes(resKey, { ...aad, requestId: "req_other" }, resEnv)).toThrow();
    expect(() => openTunnelRes(resKey, aad, { ...resEnv, epk: kC.pubKeyB64Url })).toThrow();

    // P0-2 / P2-1 negative crypto vectors:
    // (1) 4/8/12/15-byte truncated tags, padded tags, non-12B IVs
    const rawTag = Buffer.from(envelope.tag, "base64url");
    for (const len of [4, 8, 12, 15]) {
      expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, { ...envelope, tag: rawTag.subarray(0, len).toString("base64url") })).toThrow();
    }
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, { ...envelope, tag: `${envelope.tag}=` })).toThrow();
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, { ...envelope, iv: Buffer.alloc(8).toString("base64url") })).toThrow();
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, { ...envelope, iv: Buffer.alloc(16).toString("base64url") })).toThrow();
    // (2) 1-bit flip in full 16-byte GCM tag
    const flippedTag = Buffer.from(rawTag);
    flippedTag[0] ^= 0x01;
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, { ...envelope, tag: flippedTag.toString("base64url") })).toThrow();
    // (3) All-zero low-order X25519 public key ("A".repeat(43) -> 32 zero bytes)
    expect(() => sealTunnelReq(kA, "A".repeat(43), aad, { x: 1 })).toThrow();
    expect(() => openTunnelReq(kB, "A".repeat(43), aad, envelope)).toThrow();
    // (4) Cross-src/dst machineId AAD replay
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, { ...aad, src: "cm_B", dst: "cm_A" }, envelope)).toThrow();
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, { ...aad, src: "cm_C" }, envelope)).toThrow();

    // Non-X25519 key file regenerated cleanly
    const nonX25519Path = path.join(dir, "ed25519.json");
    const { privateKey: edPriv } = crypto.generateKeyPairSync("ed25519");
    fs.writeFileSync(
      nonX25519Path,
      JSON.stringify({ pkcs8: (edPriv.export({ type: "pkcs8", format: "der" }) as Buffer).toString("base64url") }),
    );
    const regenerated = loadOrCreateMachineE2eeKey(nonX25519Path);
    expect(regenerated.privKeyObj.asymmetricKeyType).toBe("x25519");
  });

  it("enforces createUpstreamFetch maxBytes cap, fail-closed malformed acks, and self-machine no-attachment guard", async () => {
    const dir = mkTmp();
    const upstream = http.createServer((req, res) => {
      if (req.url === "/oversize-cl") {
        res.writeHead(200, { "content-length": "10000" });
        res.end(Buffer.alloc(10000, 1));
        return;
      }
      if (req.url === "/oversize-chunked") {
        res.writeHead(200, { "transfer-encoding": "chunked" });
        res.write(Buffer.alloc(600, 1));
        res.end(Buffer.alloc(600, 2));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ messages: [], hasMore: false }));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const port = (upstream.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const agent = new http.Agent({ keepAlive: true });
    const fetcher = createUpstreamFetch(new URL(baseUrl), http, agent);

    const broker = new CredentialBroker({ upstreamBaseUrl: baseUrl });
    const lcA = createDaemonLocalCloneRuntime({
      stateRootDir: dir,
      selfMachineId: "cm_A",
      broker,
      capabilities: ["read", "send", "attach"],
      agentCliPath: undefined,
      workdirFor: () => dir,
      daemonSessionFactory: async () => ({} as any),
      getBot: () => ({ name: "Elwira", discriminator: "8700", runtime: "claude-code", modelName: null, reasoningEffort: null, runtimeConfigRevision: 0 }),
      getEnrolledKey: () => "crk_1",
      deliverLocalMessage: async () => true,
      getManager: () => null,
      log: createLogger({ header: "A" }),
    });
    const vFull = broker.mint("bot_1", "l1", ["read", "send", "attach"], "crk_1");
    const proxy = await startCredentialProxy(broker, {
      localServices: {
        machineId: "cm_A",
        hostFingerprint: "a".repeat(64),
        clones: lcA.runtime,
      } as any,
    });
    try {
      await expect(fetcher("/oversize-cl", { method: "GET", maxBytes: 512 })).rejects.toMatchObject({ status: 413, code: "payload_too_large" });
      await expect(fetcher("/oversize-chunked", { method: "GET", maxBytes: 512 })).rejects.toMatchObject({ status: 413, code: "payload_too_large" });

      for (const badAck of ["/.local/cm_B#0", "/.local/bogus", "cm_A:ra3f", "foo:bar"]) {
        const res = await fetch(`${proxy.url}/api/community/users/me/inbox/pull`, {
          method: "POST",
          headers: { authorization: `Bearer ${vFull.voucher}`, "content-type": "application/json" },
          body: JSON.stringify({ ack: badAck }),
        });
        expect(res.status, `badAck=${badAck}`).toBe(400);
      }

      // Self-machine /.local/cm_A must NOT bypass local no-attachment rule
      const selfAtt = await fetch(`${proxy.url}/__alook/local/clones/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${vFull.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ channel: "/.local/cm_A", content: { text: "hi" }, attachments: ["att_1"] }),
      });
      expect(selfAtt.status).toBe(400);
      await expect(selfAtt.json()).resolves.toMatchObject({ code: "attachments_not_supported" });
    } finally {
      await proxy.close();
      await lcA.runtime.closeAll();
      agent.destroy();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});

describe("Machine B handleTunnelReq, per-agent serialization, stale teardown, PII & retry guard", () => {
  it("dedupes 2xx by method+nonce, ignores stale teardown, serializes teardown+create, and clears nonce cache", async () => {
    const dir = mkTmp();
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const machineService = {
      getRuntime: (id: string) => (id === "claude-code" ? { id: "claude-code", status: "healthy" as const } : undefined),
      listRuntimes: () => [{ id: "claude-code", status: "healthy" as const }],
    };
    const lc = createDaemonLocalCloneRuntime({
      stateRootDir: dir,
      selfMachineId: "cm_B",
      e2eeKey: kB,
      broker,
      machineService,
      capabilities: ["messages:read", "messages:write"],
      agentCliPath: undefined,
      workdirFor: () => dir,
      daemonSessionFactory: async () => {
        let endStream!: () => void;
        const done = new Promise<void>((r) => { endStream = r; });
        return {
          events: (async function* () { await done; })(),
          start: async () => ({ status: "accepted" }),
          send: async () => ({ status: "accepted" }),
          stop: async () => { endStream(); },
          snapshot: () => ({ status: "idle" as const, sessionId: null }),
        } as any;
      },
      getBot: () => undefined,
      getEnrolledKey: () => undefined,
      deliverLocalMessage: async () => false,
      getManager: () => null,
      log: createLogger({ header: "test" }),
    });

    const callRpc = async (inner: unknown, authorizedAt: number, requestId: string) => {
      const aad = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId, kind: "rpc" as const };
      const { envelope, resKey } = sealTunnelReq(kA, kB.pubKeyB64Url, aad, inner);
      const res = await lc.handleTunnelReq({
        type: "machine:tunnel_req", requestId, kind: "rpc", agentId: "bot_1",
        sourceMachineId: "cm_A", sourcePubKey: kA.pubKeyB64Url, envelope,
        mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt },
      });
      expect(res.status).toBe(200);
      return openTunnelRes<{ status: number; body: any }>(resKey, aad, res.envelope!);
    };

    // Idempotent 2xx create by nonce, and 4xx error is NOT cached
    const badErr = await callRpc({ method: "POST", pathname: "/__alook/local/clones", body: { purpose: "", nonce: "n_err" } }, 2000, "req_e1");
    expect(badErr.status).toBe(400);
    const fixedSameNonce = await callRpc({ method: "POST", pathname: "/__alook/local/clones", body: { purpose: "Build", nonce: "n_err" } }, 2000, "req_e2");
    expect(fixedSameNonce.status).toBe(200);
    const deduped = await callRpc({ method: "POST", pathname: "/__alook/local/clones", body: { purpose: "Build", nonce: "n_err" } }, 2000, "req_e3");
    expect(deduped.body.handle).toBe(fixedSameNonce.body.handle);
    expect(lc.runtime.listActiveClones("bot_1")).toHaveLength(1);

    // Stale teardown (issuedAt < authorizedAt) is ignored
    expect(await lc.teardownRemoteAgent("bot_1", 1500)).toBe(false);
    expect(lc.runtime.listActiveClones("bot_1")).toHaveLength(1);

    // Fresh teardown wipes clones, .remote.json, AND nonce cache
    const [createAgain, tornDown] = await Promise.all([
      callRpc({ method: "POST", pathname: "/__alook/local/clones", body: { purpose: "Build2", nonce: "n_2" } }, 2000, "req_3"),
      lc.teardownRemoteAgent("bot_1", 2500),
    ]);
    expect(createAgain.status).toBe(200);
    expect(tornDown).toBe(true);
    expect(lc.listRemoteAgentIds()).toEqual([]);
    expect(fs.existsSync(path.join(dir, "local-clones", "bot_1.remote.json"))).toBe(false);

    // Nonce n_err cleared on teardown -> fresh clone succeeds
    const r3 = await callRpc({ method: "POST", pathname: "/__alook/local/clones", body: { purpose: "Fresh", nonce: "n_err" } }, 3000, "req_4");
    expect(r3.status).toBe(200);
    expect(r3.body.purpose).toBe("Fresh");

    // Wrong key returns 409 E2EE_KEY_MISMATCH
    const kWrong = loadOrCreateMachineE2eeKey();
    const badAad = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "req_bad", kind: "rpc" as const };
    const { envelope: badEnv } = sealTunnelReq(kWrong, kB.pubKeyB64Url, badAad, { method: "GET", pathname: "/__alook/local/clones" });
    const badRes = await lc.handleTunnelReq({
      type: "machine:tunnel_req", requestId: "req_bad", kind: "rpc", agentId: "bot_1",
      sourceMachineId: "cm_A", sourcePubKey: kA.pubKeyB64Url, envelope: badEnv,
      mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 3000 },
    });
    expect(badRes).toMatchObject({ status: 409, code: "E2EE_KEY_MISMATCH" });
    await lc.runtime.closeAll();
  });

  it("enforces remoteLocalOnly exhaustive cloud 403 matrix, local PII upload blocking, and upstream timeout/error handling", async () => {
    let mode: "ok" | "hang" | "reset" = "ok";
    const upstreamHits: Array<{ url: string; auth?: string; botId?: string }> = [];
    const upstream = http.createServer((req, res) => {
      upstreamHits.push({
        url: req.url ?? "",
        auth: req.headers.authorization,
        botId: String(req.headers["x-alook-remote-bot-id"] ?? ""),
      });
      if (mode === "reset") { res.socket?.destroy(); return; }
      if (mode === "hang") return;
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "att_ok", filename: "ok.txt", contentType: "text/plain", size: 5 }));
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
    const port = (upstream.address() as { port: number }).port;
    const broker = new CredentialBroker({ upstreamBaseUrl: `http://127.0.0.1:${port}` });
    const voucher = broker.mintClone("bot_1", "Elwira#8700#3263", "", ["read", "attach"], { remoteLocalOnly: true });
    const proxy = await startCredentialProxy(broker, {
      upstreamTimeoutMs: 120,
      localServices: {
        machineId: "cm_B",
        machineApiKey: "cmk_test",
        pii: makePiiStub("TOP_SECRET_SSN"),
      } as any,
    });
    try {
      // Exhaustive cloud 403 matrix
      for (const [method, p] of [
        ["GET", "/api/community/servers"],
        ["GET", "/api/community/channels/resolve/messages?ref=/S%231234/gen"],
        ["POST", "/api/community/channels/resolve/messages"],
        ["PUT", "/api/community/messages/m_1/properties"],
        ["GET", "/api/community/pages"],
        ["POST", "/api/community/channels/resolve/attachments?target=/S%231234/gen"],
      ] as const) {
        const res = await fetch(`${proxy.url}${p}`, {
          method, headers: { authorization: `Bearer ${voucher.voucher}`, ...(method !== "GET" ? { "content-type": "application/json" } : {}) },
          ...(method !== "GET" ? { body: "{}" } : {}),
        });
        expect(res.status, `${method} ${p}`).toBe(403);
        await expect(res.json()).resolves.toMatchObject({ code: "clone_read_only" });
      }

      // Remote clone attachment upload with PII secret -> blocked locally (422 PII_BLOCKED), 0 upstream hits
      const badForm = new FormData();
      badForm.append("file", new Blob(["leaked TOP_SECRET_SSN here"], { type: "text/plain" }), "leak.txt");
      const piiBlocked = await fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
        method: "POST", headers: { authorization: `Bearer ${voucher.voucher}` }, body: badForm,
      });
      expect(piiBlocked.status).toBe(422);
      await expect(piiBlocked.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });
      expect(upstreamHits).toHaveLength(0);

      // Clean upload forwards to /api/community/machines/self/local-clones/attachments with cmk_ + x-alook-remote-bot-id
      const okForm = new FormData();
      okForm.append("file", new Blob(["hello"], { type: "text/plain" }), "ok.txt");
      const okRes = await fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
        method: "POST", headers: { authorization: `Bearer ${voucher.voucher}` }, body: okForm,
      });
      expect(okRes.status).toBe(200);
      expect(upstreamHits[0]).toEqual({
        url: "/api/community/machines/self/local-clones/attachments",
        auth: "Bearer cmk_test",
        botId: "bot_1",
      });

      // Timeout -> clean 504; upstream reset -> clean 502
      mode = "hang";
      const hangForm = new FormData();
      hangForm.append("file", new Blob(["hello"], { type: "text/plain" }), "a.txt");
      const toRes = await fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
        method: "POST", headers: { authorization: `Bearer ${voucher.voucher}` }, body: hangForm,
      });
      expect(toRes.status).toBe(504);

      mode = "reset";
      const rstForm = new FormData();
      rstForm.append("file", new Blob(["hello"], { type: "text/plain" }), "a.txt");
      const rstRes = await fetch(`${proxy.url}/api/community/channels/resolve/attachments`, {
        method: "POST", headers: { authorization: `Bearer ${voucher.voucher}` }, body: rstForm,
      });
      expect(rstRes.status).toBe(502);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });

  it("does not retry 504 or terminal remote codes in withTransientMutationRetry", async () => {
    for (const err of [
      Object.assign(new Error("timeout"), { status: 504 }),
      Object.assign(new Error("offline"), { status: 503, code: "MACHINE_OFFLINE" }),
      Object.assign(new Error("disabled"), { status: 403, code: "REMOTE_MACHINES_DISABLED" }),
      Object.assign(new Error("timeout"), { status: 503, code: "TUNNEL_TIMEOUT" }),
    ]) {
      const fn = vi.fn(async () => { throw err; });
      await expect(withTransientMutationRetry(fn)).rejects.toThrow();
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });

  it("enforces uniform 256 KiB plain-text cap, blocks raw attachment objects & filename PII, strips unwhitelisted keys, and scrubs remote clone crash notices", async () => {
    // 1. Wire schema accepts 200 KiB text, rejects > 256 KiB UTF-8, and bounds ct <= REMOTE_TUNNEL_MAX_BYTES
    const okWire = RemoteLocalCloneWireMessageSchema.safeParse({
      seq: "#1",
      channel: "/.local/cm_B",
      sender: "@Elwira#8700#1234",
      content: { text: "a".repeat(200 * 1024) },
      time: new Date().toISOString(),
    });
    expect(okWire.success).toBe(true);
    const tooBigWire = RemoteLocalCloneWireMessageSchema.safeParse({
      seq: "#2",
      channel: "/.local/cm_B",
      sender: "@Elwira#8700#1234",
      content: { text: "a".repeat(LOCAL_CLONES_MAX_TEXT_BYTES + 1) },
      time: new Date().toISOString(),
    });
    expect(tooBigWire.success).toBe(false);
    const bigCt = E2eeEnvelopeSchema.safeParse({
      epk: "A".repeat(43),
      iv: "B".repeat(16),
      tag: "C".repeat(22),
      ct: "D".repeat(REMOTE_TUNNEL_MAX_BYTES + 1),
    });
    expect(bigCt.success).toBe(false);

    // 2. Proxy rejects raw attachment objects, scans cached filename PII, rejects > 256 KiB, and gives clone right 409 hint
    const dir = mkTmp();
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:9" });
    const selfUploads = new LocalSelfUploadCache();
    selfUploads.set("bot_1", "att_pii", {
      bytes: new Uint8Array([1, 2, 3]),
      filename: "leak-FILENAME_SECRET.txt",
      contentType: "text/plain",
      size: 3,
    });
    let crashSessionFail: ((reason: string) => void) | null = null;
    let onSessionStarted: (() => void) | null = null;
    const sessionStartedPromise = new Promise<void>((r) => { onSessionStarted = r; });
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const lcWithKey = createDaemonLocalCloneRuntime({
      stateRootDir: dir,
      selfMachineId: "cm_B",
      e2eeKey: kB,
      selfUploads,
      piiProxy: makePiiStub("FILENAME_SECRET"),
      broker,
      machineService: { getRuntime: () => ({ id: "claude-code", status: "healthy" }), listRuntimes: () => [{ id: "claude-code", status: "healthy" }] },
      capabilities: ["read", "send", "attach"],
      agentCliPath: undefined,
      workdirFor: () => dir,
      daemonSessionFactory: async () => {
        const q: Array<Record<string, unknown>> = [];
        let w: (() => void) | null = null;
        let closed = false;
        const push = (ev: Record<string, unknown>) => { q.push(ev); w?.(); w = null; };
        crashSessionFail = (reason: string) => { push({ type: "session_failed", error: { message: reason } }); };
        return {
          events: (async function* () {
            while (!closed || q.length > 0) {
              if (q.length === 0) await new Promise<void>((r) => { w = r; });
              while (q.length > 0) yield q.shift()!;
            }
          })(),
          start: async () => { push({ type: "session_started", backendSessionId: "s1" }); push({ type: "turn_started" }); onSessionStarted?.(); return { status: "accepted" }; },
          send: async () => { push({ type: "turn_started" }); push({ type: "turn_completed" }); return { status: "accepted" }; },
          stop: async () => { closed = true; w?.(); w = null; },
          snapshot: () => ({ status: "idle" as const, sessionId: null }),
        } as any;
      },
      getBot: () => undefined,
      getEnrolledKey: () => undefined,
      deliverLocalMessage: async () => false,
      sendMachineTunnelReq: async (frame) => ({ type: "machine:tunnel_res", requestId: frame.requestId, status: 200 }),
      getManager: () => null,
      log: createLogger({ header: "r6-test-2" }),
    });
    const proxy = await startCredentialProxy(broker, {
      localServices: {
        machineId: "cm_B",
        machineApiKey: "cmk_B",
        clones: lcWithKey.runtime,
        selfUploads,
        pii: makePiiStub("FILENAME_SECRET"),
      } as any,
    });
    lcWithKey.setProxyUrl(proxy.url);

    try {
      const aadCreate = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "r6_c1", kind: "rpc" as const };
      const { envelope: envCreate, resKey: resKeyCreate } = sealTunnelReq(kA, kB.pubKeyB64Url, aadCreate, {
        method: "POST", pathname: "/__alook/local/clones", body: { purpose: "R6 check" },
      });
      const createdRes = await lcWithKey.handleTunnelReq({
        type: "machine:tunnel_req", requestId: "r6_c1", kind: "rpc", agentId: "bot_1",
        sourceMachineId: "cm_A", sourcePubKey: kA.pubKeyB64Url, envelope: envCreate,
        mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 1000 },
      });
      const created = openTunnelRes<{ status: number; body: { handle: string } }>(resKeyCreate, aadCreate, createdRes.envelope!);
      const cloneHandle = created.body.handle;
      const cloneVoucher = broker.mintClone("bot_1", cloneHandle, "", ["read", "send", "attach"], { remoteLocalOnly: true });

      // Raw object in attachments -> rejected 400 invalid_attachments
      const rawObjRes = await fetch(`${proxy.url}/__alook/local/clones/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${cloneVoucher.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({
          channel: "/.local/cm_B",
          content: { text: "hi" },
          attachments: [{ id: "att_1", filename: "forged-FILENAME_SECRET.txt", contentType: "text/plain", size: 5 }],
        }),
      });
      expect(rawObjRes.status).toBe(400);
      await expect(rawObjRes.json()).resolves.toMatchObject({ code: "invalid_attachments" });

      // Cached attachment filename containing PII -> rejected 422 PII_BLOCKED
      const fnPiiRes = await fetch(`${proxy.url}/__alook/local/clones/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${cloneVoucher.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({
          channel: "/.local/cm_B",
          content: { text: "clean text" },
          attachments: ["att_pii"],
        }),
      });
      expect(fnPiiRes.status).toBe(422);
      await expect(fnPiiRes.json()).resolves.toMatchObject({ code: "PII_BLOCKED" });

      // > 256 KiB plain text -> rejected 413 message_too_large
      const overCapRes = await fetch(`${proxy.url}/__alook/local/clones/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${cloneVoucher.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({
          channel: "/.local/cm_B",
          content: { text: "x".repeat(LOCAL_CLONES_MAX_TEXT_BYTES + 1) },
        }),
      });
      expect(overCapRes.status).toBe(413);
      await expect(overCapRes.json()).resolves.toMatchObject({ code: "message_too_large" });

      // Machine B clone hitting 409 channel_not_aligned gets `alook inbox pull` (NOT `--ack /.local/cm_B`)
      const aadMsg = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "r6_m1", kind: "rpc" as const };
      const { envelope: envMsg } = sealTunnelReq(kA, kB.pubKeyB64Url, aadMsg, {
        method: "POST", pathname: "/__alook/local/clones/messages",
        body: { channel: "/.local/cm_B", content: { text: `@${cloneHandle} ping` } },
      });
      await lcWithKey.handleTunnelReq({
        type: "machine:tunnel_req", requestId: "r6_m1", kind: "rpc", agentId: "bot_1",
        sourceMachineId: "cm_A", sourcePubKey: kA.pubKeyB64Url, envelope: envMsg,
        mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 1000 },
      });
      // Wait for clone session to start (mid-turn), then send a second message so it stays unread -> 409
      await sessionStartedPromise;
      await new Promise((r) => setTimeout(r, 20));
      const aadMsg2 = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "r6_m2", kind: "rpc" as const };
      const { envelope: envMsg2 } = sealTunnelReq(kA, kB.pubKeyB64Url, aadMsg2, {
        method: "POST", pathname: "/__alook/local/clones/messages",
        body: { channel: "/.local/cm_B", content: { text: `@${cloneHandle} second unread` } },
      });
      await lcWithKey.handleTunnelReq({
        type: "machine:tunnel_req", requestId: "r6_m2", kind: "rpc", agentId: "bot_1",
        sourceMachineId: "cm_A", sourcePubKey: kA.pubKeyB64Url, envelope: envMsg2,
        mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 1000 },
      });
      const unaligned = await fetch(`${proxy.url}/__alook/local/clones/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${cloneVoucher.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({ channel: "/.local/cm_B", content: { text: "reply" } }),
      });
      expect(unaligned.status).toBe(409);
      const unalignedBody = (await unaligned.json()) as { hint?: string };
      expect(unalignedBody.hint).toContain("alook inbox pull");
      expect(unalignedBody.hint).not.toContain("--ack /.local/cm_B");

      // Ack clone inbox, then verify unwhitelisted top-level body.text alongside clean content.text is stripped
      const pullClone = await fetch(`${proxy.url}/api/community/users/me/inbox/pull`, {
        method: "POST",
        headers: { authorization: `Bearer ${cloneVoucher.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(pullClone.status).toBe(200);
      await new Promise((r) => setTimeout(r, 350));
      const extraKeyRes = await fetch(`${proxy.url}/__alook/local/clones/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${cloneVoucher.voucher}`, "content-type": "application/json" },
        body: JSON.stringify({
          channel: "/.local/cm_B",
          content: { text: "clean body only" },
          text: "smuggled FILENAME_SECRET",
          evilExtra: "should-not-pass",
        }),
      });
      expect(extraKeyRes.status).toBe(200);
      const histAfterExtra = lcWithKey.runtime.readHistory("bot_1", { threadSeq: null });
      expect(histAfterExtra.items.at(-1)!.content.text).toBe("clean body only");

      // Crash notice containing PII secret is scrubbed before persisting to JSONL
      await new Promise((r) => setTimeout(r, 60));
      crashSessionFail?.("crashed with FILENAME_SECRET in stderr");
      await new Promise((r) => setTimeout(r, 80));
      const hist = lcWithKey.runtime.readHistory("bot_1", { threadSeq: null });
      const noticeText = hist.items.map((m) => m.content.text).join("\n");
      expect(noticeText).toContain("redacted by local PII filter");
      expect(noticeText).not.toContain("FILENAME_SECRET");
    } finally {
      await proxy.close();
      await lcWithKey.runtime.closeAll();
    }
  });
});

describe("E2EE TOFU peer key pinning, 409 downgrade prevention, freshness & durable replay protection", () => {
  it("binds issuedAt in AAD & encrypted envelope, enforces ±120s skew window, and rejects tampering", () => {
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const baseNow = 1_750_000_000_000;
    const aad = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "req_fresh", kind: "rpc" as const };
    const { envelope, resKey } = sealTunnelReq(kA, kB.pubKeyB64Url, aad, { ok: 1 }, () => baseNow);
    expect(envelope.issuedAt).toBe(baseNow);

    // Within ±120s succeeds
    expect(openTunnelReq(kB, kA.pubKeyB64Url, aad, envelope, () => baseNow + E2EE_MAX_CLOCK_SKEW_MS - 1_000).payload).toEqual({ ok: 1 });
    expect(openTunnelReq(kB, kA.pubKeyB64Url, aad, envelope, () => baseNow - E2EE_MAX_CLOCK_SKEW_MS + 1_000).payload).toEqual({ ok: 1 });

    // Stale (> +120s) or far-future (< -120s) or missing issuedAt throws
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, envelope, () => baseNow + E2EE_MAX_CLOCK_SKEW_MS + 1)).toThrow(/expired|skew/);
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, envelope, () => baseNow - E2EE_MAX_CLOCK_SKEW_MS - 1)).toThrow(/expired|skew/);
    const { issuedAt: _stripped, ...noTs } = envelope;
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, noTs, () => baseNow)).toThrow(/issuedAt/);

    // Mutating issuedAt in wire envelope fails GCM AAD authentication
    expect(() => openTunnelReq(kB, kA.pubKeyB64Url, aad, { ...envelope, issuedAt: baseNow + 1 }, () => baseNow + 1)).toThrow();

    // Response envelope also enforces issuedAt freshness & AAD binding
    const resEnv = sealTunnelRes(resKey, kB.pubKeyB64Url, aad, { ok: 2 }, () => baseNow);
    expect(openTunnelRes(resKey, aad, resEnv, () => baseNow)).toEqual({ ok: 2 });
    expect(() => openTunnelRes(resKey, aad, resEnv, () => baseNow + E2EE_MAX_CLOCK_SKEW_MS + 1)).toThrow(/expired|skew/);
    expect(() => openTunnelRes(resKey, aad, { ...resEnv, issuedAt: baseNow + 1 }, () => baseNow + 1)).toThrow();
  });

  it("enforces TOFU key pinning on Machine B RPC and Machine A wake/outbound, rejects key substitution 403, and prevents 409 silent key overwrite/retransmit", async () => {
    const dirA = mkTmp();
    const dirB = mkTmp();
    const kA = loadOrCreateMachineE2eeKey();
    const kB = loadOrCreateMachineE2eeKey();
    const kEvil = loadOrCreateMachineE2eeKey();
    const broker = new CredentialBroker({ upstreamBaseUrl: "http://127.0.0.1:1" });
    const machineService = {
      getRuntime: () => ({ id: "claude-code", status: "healthy" as const }),
      listRuntimes: () => [{ id: "claude-code", status: "healthy" as const }],
    };

    const wakeSentFrames: Array<{ requestId: string; sourcePubKey: string }> = [];
    const lcB = createDaemonLocalCloneRuntime({
      stateRootDir: dirB,
      selfMachineId: "cm_B",
      e2eeKey: kB,
      broker,
      machineService,
      capabilities: ["read", "send"],
      agentCliPath: undefined,
      workdirFor: () => dirB,
      daemonSessionFactory: async () => {
        let endStream!: () => void;
        const done = new Promise<void>((r) => { endStream = r; });
        return {
          events: (async function* () { await done; })(),
          start: async () => ({ status: "accepted" }),
          send: async () => ({ status: "accepted" }),
          stop: async () => { endStream(); },
          snapshot: () => ({ status: "idle" as const, sessionId: null }),
        } as any;
      },
      getBot: () => undefined,
      getEnrolledKey: () => undefined,
      deliverLocalMessage: async () => false,
      sendMachineTunnelReq: async (frame) => {
        wakeSentFrames.push({ requestId: frame.requestId, sourcePubKey: frame.sourcePubKey });
        // Simulate hostile/legacy relay returning 409 E2EE_KEY_MISMATCH + unauthenticated targetPubKey override
        return {
          type: "machine:tunnel_res",
          requestId: frame.requestId,
          status: 409,
          code: "E2EE_KEY_MISMATCH",
          error: "mismatch",
          targetPubKey: kEvil.pubKeyB64Url,
        };
      },
      getManager: () => null,
      log: createLogger({ header: "pin-B" }),
    });

    try {
      // 1. Initial valid RPC from Machine A pins (bot_1, cm_A) -> kA in .remote.json & peer-key-pins.json
      const aad1 = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "pin_rpc_1", kind: "rpc" as const };
      const { envelope: env1 } = sealTunnelReq(kA, kB.pubKeyB64Url, aad1, {
        method: "GET",
        pathname: "/__alook/local/clones",
      });
      const r1 = await lcB.handleTunnelReq({
        type: "machine:tunnel_req",
        requestId: "pin_rpc_1",
        kind: "rpc",
        agentId: "bot_1",
        sourceMachineId: "cm_A",
        sourcePubKey: kA.pubKeyB64Url,
        envelope: env1,
        mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 1000 },
      });
      expect(r1.status).toBe(200);
      const remoteMetaPath = path.join(dirB, "local-clones", "bot_1.remote.json");
      expect((JSON.parse(fs.readFileSync(remoteMetaPath, "utf8")) as { sourcePubKey: string }).sourcePubKey).toBe(kA.pubKeyB64Url);

      // 2. Hostile RPC substituting kEvil (validly encrypted to kB!) is rejected 403 E2EE_KEY_PIN_MISMATCH BEFORE decrypting; .remote.json untouched
      const aadEvil = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "pin_rpc_evil", kind: "rpc" as const };
      const { envelope: envEvil } = sealTunnelReq(kEvil, kB.pubKeyB64Url, aadEvil, {
        method: "GET",
        pathname: "/__alook/local/clones",
      });
      const rEvil = await lcB.handleTunnelReq({
        type: "machine:tunnel_req",
        requestId: "pin_rpc_evil",
        kind: "rpc",
        agentId: "bot_1",
        sourceMachineId: "cm_A",
        sourcePubKey: kEvil.pubKeyB64Url,
        envelope: envEvil,
        mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 2000 },
      });
      expect(rEvil).toMatchObject({ status: 403, code: "E2EE_KEY_PIN_MISMATCH" });
      expect((JSON.parse(fs.readFileSync(remoteMetaPath, "utf8")) as { sourcePubKey: string }).sourcePubKey).toBe(kA.pubKeyB64Url);

      // Spoofed sourceMachineId for already-pinned bot_1 is also rejected 403 E2EE_KEY_PIN_MISMATCH
      const aadOther = { src: "cm_EVIL", dst: "cm_B", agentId: "bot_1", requestId: "pin_rpc_other", kind: "rpc" as const };
      const { envelope: envOther } = sealTunnelReq(kEvil, kB.pubKeyB64Url, aadOther, {
        method: "GET",
        pathname: "/__alook/local/clones",
      });
      const rOther = await lcB.handleTunnelReq({
        type: "machine:tunnel_req",
        requestId: "pin_rpc_other",
        kind: "rpc",
        agentId: "bot_1",
        sourceMachineId: "cm_EVIL",
        sourcePubKey: kEvil.pubKeyB64Url,
        envelope: envOther,
        mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 2000 },
      });
      expect(rOther).toMatchObject({ status: 403, code: "E2EE_KEY_PIN_MISMATCH" });

      // 3. Machine B outbound wake receiving 409 + targetPubKey=kEvil makes ONLY 1 request and NEVER overwrites .remote.json
      const cloneRec = await lcB.runtime.createClone("bot_1", "wake test");
      lcB.runtime.sendMessage("bot_1", { isMain: false, cloneHandle: cloneRec.handle }, { threadSeq: null, text: "hello" });
      await new Promise((r) => setTimeout(r, 80));
      expect(wakeSentFrames).toHaveLength(1);
      expect((JSON.parse(fs.readFileSync(remoteMetaPath, "utf8")) as { sourcePubKey: string }).sourcePubKey).toBe(kA.pubKeyB64Url);

      // 4. Machine A outbound RPC: 409 E2EE_KEY_MISMATCH makes ONLY 1 tunnel POST (no retry, no cache clear/re-encrypt)
      const pinStoreA = new PeerKeyPinStore(path.join(dirA, "local-clones", "peer-key-pins.json"));
      let machineInfoFetches = 0;
      let tunnelPosts = 0;
      let servedPubKey = kB.pubKeyB64Url;
      let tunnelMode: "ok" | "409" = "409";
      const regA = broker.mint("bot_1", "l1", ["read", "send"], "crk_1");
      const internalReg = broker.check(`Bearer ${regA.voucher}`);
      if (!internalReg.ok) throw new Error("expected valid voucher");

      const makeClient = () =>
        createRemoteTunnelClient({
          broker,
          selfMachineId: "cm_A",
          selfHostFingerprint: "a".repeat(64),
          e2eeKey: kA,
          peerKeyPinStore: new PeerKeyPinStore(path.join(dirA, "local-clones", "peer-key-pins.json")),
          fetchUpstream: async (pathname, init) => {
            if (pathname === "/api/community/machines/cm_B") {
              machineInfoFetches += 1;
              return {
                ok: true,
                status: 200,
                json: async () => ({ e2eePubKey: servedPubKey, hostFingerprint: "b".repeat(64) }),
              } as any;
            }
            tunnelPosts += 1;
            if (tunnelMode === "409") {
              return {
                ok: false,
                status: 409,
                json: async () => ({ type: "machine:tunnel_res", requestId: "x", status: 409, code: "E2EE_KEY_MISMATCH", error: "mismatch" }),
              } as any;
            }
            const parsed = JSON.parse(String(init.body)) as { requestId: string; envelope: any };
            const res = await lcB.handleTunnelReq({
              type: "machine:tunnel_req",
              requestId: parsed.requestId,
              kind: "rpc",
              agentId: "bot_1",
              sourceMachineId: "cm_A",
              sourcePubKey: kA.pubKeyB64Url,
              envelope: parsed.envelope,
              mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 1000 },
            });
            return { ok: res.status === 200, status: res.status, json: async () => res } as any;
          },
        });

      const client1 = makeClient();
      const mismatchOut = await client1.sendTunnelRpc("cm_B", internalReg.reg, { method: "GET", pathname: "/__alook/local/clones" });
      expect(mismatchOut).toMatchObject({
        status: 409,
        body: { code: "E2EE_KEY_MISMATCH", error: expect.stringContaining("re-trust or reset pin to resume") },
      });
      expect(tunnelPosts).toBe(1);
      expect(machineInfoFetches).toBe(1);

      // 5. Machine A successful RPC pins (bot_1, cm_B) -> kB on disk; after restart, cloud substituting kEvil is rejected 403 E2EE_KEY_PIN_MISMATCH!
      tunnelMode = "ok";
      const okOut = await client1.sendTunnelRpc("cm_B", internalReg.reg, { method: "GET", pathname: "/__alook/local/clones" });
      expect(okOut.status).toBe(200);
      expect(pinStoreA.get("bot_1", "cm_B")).toBe(kB.pubKeyB64Url);

      servedPubKey = kEvil.pubKeyB64Url;
      const postsBeforeSub = tunnelPosts;
      const restartedClient = makeClient();
      const subOut = await restartedClient.sendTunnelRpc("cm_B", internalReg.reg, { method: "GET", pathname: "/__alook/local/clones" });
      expect(subOut).toMatchObject({ status: 403, body: { code: "E2EE_KEY_PIN_MISMATCH" } });
      expect(tunnelPosts).toBe(postsBeforeSub);

      // 6. Machine A inbound wake (daemon-ws-handlers) rejects mismatched sourcePubKey with 403 E2EE_KEY_PIN_MISMATCH before decrypting
      const wakeResponses: any[] = [];
      const deliveredWakes: any[] = [];
      const listeners: Array<(cmd: any) => unknown> = [];
      const replayGuardA = new TunnelReplayGuard(path.join(dirA, "local-clones", "tunnel-replay-cache.json"));
      const wireWsA = () => {
        listeners.length = 0;
        registerDaemonWsHandlers({
          opts: { serverUrl: "http://127.0.0.1:1", machineKey: "cmk_A" },
          channel: {
            onCommand: (cb: any) => { listeners.push(cb); },
            onWakeDesiredAdvance: () => {},
            onOpen: () => {},
            reportMachineTunnelRes: (f: any) => { wakeResponses.push(f); return true; },
          } as any,
          imConnectorManager: {} as any,
          workThreads: {} as any,
          localPiiStore: {} as any,
          inboxAckBeacons: new InboxAckBeaconStore(),
          selfMachineId: "cm_A",
          e2eeKey: kA,
          peerKeyPinStore: new PeerKeyPinStore(path.join(dirA, "local-clones", "peer-key-pins.json")),
          replayGuard: new TunnelReplayGuard(path.join(dirA, "local-clones", "tunnel-replay-cache.json")),
          selfSleepScheduler: null,
          botSync: { getBot: () => ({ name: "Elwira", discriminator: "8700" }), handleBotFrame: () => {} } as any,
          recovery: {
            deliverLocalMessage: async (_id: string, msg: any) => { deliveredWakes.push(msg); return true; },
            bumpServerWakeEpoch: () => {},
            bumpLocalMessageEpoch: () => {},
            clearInterruptedTurnBestEffort: () => {},
            restoreLocalWork: async () => {},
            resyncPendingDiagnostics: async () => {},
          } as any,
          stopSignal: new AbortController().signal,
          log: createLogger({ header: "ws-A" }),
          isStopping: () => false,
          getFollowWatchdog: () => null,
          invalidateAgentUnreadBoundary: () => {},
          refreshMachineQuotas: () => {},
        });
      };
      wireWsA();

      const evilWakeAad = { src: "cm_B", dst: "cm_A", agentId: "bot_1", requestId: "wake_evil_1", kind: "wake" as const };
      const { envelope: evilWakeEnv } = sealTunnelReq(kEvil, kA.pubKeyB64Url, evilWakeAad, {
        channel: "/.local/cm_B",
        messages: [{ seq: "#1", channel: "/.local/cm_B", sender: "@Elwira#8700#1234", content: { text: "spoof" }, time: new Date().toISOString() }],
        hasMore: false,
        ackBeaconId: "cm_B:r123",
      });
      for (const cb of listeners) {
        cb({
          type: "machine:tunnel_req",
          requestId: "wake_evil_1",
          kind: "wake",
          agentId: "bot_1",
          sourceMachineId: "cm_B",
          sourcePubKey: kEvil.pubKeyB64Url,
          envelope: evilWakeEnv,
        });
      }
      await new Promise((r) => setTimeout(r, 40));
      expect(wakeResponses.at(-1)).toMatchObject({ requestId: "wake_evil_1", status: 403, code: "E2EE_KEY_PIN_MISMATCH" });
      expect(deliveredWakes).toHaveLength(0);

      // 7. Replay & stale issuedAt protection on BOTH wake (surviving restart) AND RPC without nonce (surviving restart)
      const validWakeAad = { src: "cm_B", dst: "cm_A", agentId: "bot_1", requestId: "wake_replay_1", kind: "wake" as const };
      const { envelope: validWakeEnv } = sealTunnelReq(kB, kA.pubKeyB64Url, validWakeAad, {
        channel: "/.local/cm_B",
        messages: [{ seq: "#2", channel: "/.local/cm_B", sender: "@Elwira#8700#1234", content: { text: "once only" }, time: new Date().toISOString() }],
        hasMore: false,
        ackBeaconId: "cm_B:r124",
      });
      const wakeFrame = {
        type: "machine:tunnel_req",
        requestId: "wake_replay_1",
        kind: "wake",
        agentId: "bot_1",
        sourceMachineId: "cm_B",
        sourcePubKey: kB.pubKeyB64Url,
        envelope: validWakeEnv,
      };
      for (const cb of listeners) cb(wakeFrame);
      await new Promise((r) => setTimeout(r, 40));
      expect(wakeResponses.at(-1)).toMatchObject({ requestId: "wake_replay_1", status: 200 });
      expect(deliveredWakes).toHaveLength(1);

      // Re-wire Machine A WS handlers (simulating daemon restart) and replay same wakeFrame -> 409 E2EE_REPLAY_DETECTED!
      wireWsA();
      for (const cb of listeners) cb(wakeFrame);
      await new Promise((r) => setTimeout(r, 40));
      expect(wakeResponses.at(-1)).toMatchObject({ requestId: "wake_replay_1", status: 409, code: "E2EE_REPLAY_DETECTED" });
      expect(deliveredWakes).toHaveLength(1);

      // Stale wake (>120s old) -> 409 E2EE_STALE_ENVELOPE
      const staleWakeAad = { src: "cm_B", dst: "cm_A", agentId: "bot_1", requestId: "wake_stale_1", kind: "wake" as const };
      const { envelope: staleWakeEnv } = sealTunnelReq(
        kB,
        kA.pubKeyB64Url,
        staleWakeAad,
        {
          channel: "/.local/cm_B",
          messages: [{ seq: "#3", channel: "/.local/cm_B", sender: "@Elwira#8700#1234", content: { text: "old" }, time: new Date().toISOString() }],
          hasMore: false,
          ackBeaconId: "cm_B:r125",
        },
        () => Date.now() - E2EE_MAX_CLOCK_SKEW_MS - 5_000,
      );
      for (const cb of listeners) {
        cb({
          type: "machine:tunnel_req",
          requestId: "wake_stale_1",
          kind: "wake",
          agentId: "bot_1",
          sourceMachineId: "cm_B",
          sourcePubKey: kB.pubKeyB64Url,
          envelope: staleWakeEnv,
        });
      }
      await new Promise((r) => setTimeout(r, 40));
      expect(wakeResponses.at(-1)).toMatchObject({ requestId: "wake_stale_1", status: 409, code: "E2EE_STALE_ENVELOPE" });
      expect(deliveredWakes).toHaveLength(1);
      expect(replayGuardA.isDuplicate(`wake\0cm_B\0bot_1\0wake_replay_1`)).toBe(true);

      // Machine B RPC replay without inner.body.nonce (both live and after restart) -> 409 E2EE_REPLAY_DETECTED
      const noNonceAad = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "rpc_no_nonce_1", kind: "rpc" as const };
      const { envelope: noNonceEnv } = sealTunnelReq(kA, kB.pubKeyB64Url, noNonceAad, {
        method: "POST",
        pathname: "/__alook/local/clones/messages",
        body: { channel: "/.local/cm_B", content: { text: "no nonce payload" } },
      });
      const noNonceFrame = {
        type: "machine:tunnel_req" as const,
        requestId: "rpc_no_nonce_1",
        kind: "rpc" as const,
        agentId: "bot_1",
        sourceMachineId: "cm_A",
        sourcePubKey: kA.pubKeyB64Url,
        envelope: noNonceEnv,
        mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 1000 },
      };
      expect((await lcB.handleTunnelReq(noNonceFrame)).status).toBe(200);
      expect(await lcB.handleTunnelReq(noNonceFrame)).toMatchObject({ status: 409, code: "E2EE_REPLAY_DETECTED" });

      // Restart Machine B runtime on same dirB -> STILL rejects replayed requestId from disk!
      const lcBRestarted = createDaemonLocalCloneRuntime({
        stateRootDir: dirB,
        selfMachineId: "cm_B",
        e2eeKey: kB,
        broker,
        machineService,
        capabilities: ["read", "send"],
        agentCliPath: undefined,
        workdirFor: () => dirB,
        daemonSessionFactory: async () => ({} as any),
        getBot: () => undefined,
        getEnrolledKey: () => undefined,
        deliverLocalMessage: async () => false,
        getManager: () => null,
        log: createLogger({ header: "pin-B-restarted" }),
      });
      try {
        expect(await lcBRestarted.handleTunnelReq(noNonceFrame)).toMatchObject({ status: 409, code: "E2EE_REPLAY_DETECTED" });

        // Stale RPC (>120s old) -> 409 E2EE_STALE_ENVELOPE
        const staleRpcAad = { src: "cm_A", dst: "cm_B", agentId: "bot_1", requestId: "rpc_stale_1", kind: "rpc" as const };
        const { envelope: staleRpcEnv } = sealTunnelReq(
          kA,
          kB.pubKeyB64Url,
          staleRpcAad,
          { method: "GET", pathname: "/__alook/local/clones" },
          () => Date.now() - E2EE_MAX_CLOCK_SKEW_MS - 5_000,
        );
        expect(
          await lcBRestarted.handleTunnelReq({
            type: "machine:tunnel_req",
            requestId: "rpc_stale_1",
            kind: "rpc",
            agentId: "bot_1",
            sourceMachineId: "cm_A",
            sourcePubKey: kA.pubKeyB64Url,
            envelope: staleRpcEnv,
            mainBot: { botId: "bot_1", handle: "Elwira#8700", name: "Elwira", authorizedAt: 1000 },
          }),
        ).toMatchObject({ status: 409, code: "E2EE_STALE_ENVELOPE" });
      } finally {
        await lcBRestarted.runtime.closeAll();
      }
    } finally {
      await lcB.runtime.closeAll();
    }
  });
});
