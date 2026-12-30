import { EventEmitter } from "node:events";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import * as zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonGateway } from "../auth/daemon-gateway.js";
import { OwnerTrustStore } from "../auth/owner-trust-store.js";
import {
  generateEd25519KeyPair,
  makeTempDirFactory,
  signOwnerMessage,
} from "../auth/owner-auth.test-helpers.js";
import { CredentialBroker } from "./credential-broker.js";
import { startCredentialProxy } from "./credential-proxy.js";
import {
  pipeJsonResponse,
  readBoundedJsonStream,
  writeOwnerAuthVerifyFailed502,
} from "./json-response-pipeline.js";
import { handleInboxPullOrAckResponse } from "./proxy-inbox-observer.js";
import { PullSendAlignmentGuard } from "./pull-send-alignment-guard.js";

const tmp = makeTempDirFactory("alook-proxy-pipe-cov-");
const OWNER_ID = "owner_pipe_1";
const MACHINE_ID = "cm_pipe_1234567890";

afterEach(() => {
  tmp.cleanup();
  vi.restoreAllMocks();
});

function makeIncoming(
  chunks: Array<Buffer | string>,
  headers: http.IncomingHttpHeaders = {},
  opts?: { errorAfter?: Error; prematureClose?: boolean },
): http.IncomingMessage {
  const stream = new Readable({ read() {} }) as unknown as http.IncomingMessage & Readable;
  stream.headers = headers;
  stream.statusCode = 200;
  queueMicrotask(() => {
    for (const c of chunks) stream.push(typeof c === "string" ? Buffer.from(c, "utf8") : c);
    if (opts?.errorAfter) {
      stream.emit("error", opts.errorAfter);
    } else if (opts?.prematureClose) {
      stream.emit("close");
    } else {
      stream.push(null);
    }
  });
  return stream;
}

function makeResponseCapture(): {
  res: http.ServerResponse;
  done: Promise<{ status: number; headers: http.OutgoingHttpHeaders; body: Buffer }>;
} {
  let status = 200;
  let headers: http.OutgoingHttpHeaders = {};
  const chunks: Buffer[] = [];
  let resolveDone!: (v: { status: number; headers: http.OutgoingHttpHeaders; body: Buffer }) => void;
  const done = new Promise<{ status: number; headers: http.OutgoingHttpHeaders; body: Buffer }>((r) => {
    resolveDone = r;
  });
  const emitter = new EventEmitter();
  const res = Object.assign(emitter, {
    destroyed: false,
    writableEnded: false,
    writeHead(code: number, hdrs?: http.OutgoingHttpHeaders) {
      status = code;
      if (hdrs) headers = { ...hdrs };
      return res;
    },
    write(chunk: Buffer | string) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      return true;
    },
    end(chunk?: Buffer | string) {
      if (chunk) chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
      (res as unknown as { writableEnded: boolean }).writableEnded = true;
      resolveDone({ status, headers, body: Buffer.concat(chunks) });
      return res;
    },
  }) as unknown as http.ServerResponse;
  return { res, done };
}

describe("json-response-pipeline coverage", () => {
  it("covers readBoundedJsonStream encodings (deflate, br, unsupported), overflow, skipParseIf, invalid JSON, error & close", async () => {
    const jsonBuf = Buffer.from(JSON.stringify({ ok: true }), "utf8");

    // Deflate & Brotli bounded decompression
    const deflated = zlib.deflateSync(jsonBuf);
    const defRes = await readBoundedJsonStream(
      makeIncoming([deflated], { "content-encoding": "deflate" }),
      1024,
      { allowDecompress: true },
    );
    expect(defRes).toMatchObject({ ok: true, parsed: { ok: true }, decompressed: true });

    const brotli = zlib.brotliCompressSync(jsonBuf);
    const brRes = await readBoundedJsonStream(
      makeIncoming([brotli], { "content-encoding": "br" }),
      1024,
      { allowDecompress: true },
    );
    expect(brRes).toMatchObject({ ok: true, parsed: { ok: true }, decompressed: true });

    // Unsupported encoding
    const unsupRes = await readBoundedJsonStream(
      makeIncoming([jsonBuf], { "content-encoding": "zstd" }),
      1024,
      { allowDecompress: true },
    );
    expect(unsupRes).toMatchObject({ ok: false, reason: "overflow" });

    // Decompressed bomb overflow
    const bigGzip = zlib.gzipSync(Buffer.alloc(2048, 0x61));
    const bombRes = await readBoundedJsonStream(
      makeIncoming([bigGzip], { "content-encoding": "gzip" }),
      128,
      { allowDecompress: true },
    );
    expect(bombRes).toMatchObject({ ok: false, reason: "overflow" });

    // Compressed rejected when !allowDecompress && !passthroughCompressed
    const rejComp = await readBoundedJsonStream(
      makeIncoming([bigGzip], { "content-encoding": "gzip" }),
      1024,
      { allowDecompress: false, passthroughCompressed: false },
    );
    expect(rejComp).toMatchObject({ ok: false, reason: "compressed" });

    // Raw byte overflow
    const rawOv = await readBoundedJsonStream(makeIncoming([Buffer.alloc(200, 0x61)]), 64);
    expect(rawOv).toMatchObject({ ok: false, reason: "overflow" });

    // skipParseIf
    const skipped = await readBoundedJsonStream(makeIncoming([jsonBuf]), 1024, {
      skipParseIf: () => true,
    });
    expect(skipped).toMatchObject({ ok: true, skippedParse: true, jsonValid: false });

    // Invalid JSON with allowInvalidJson: false
    const badJson = await readBoundedJsonStream(makeIncoming(["{not-json"]), 1024, {
      allowInvalidJson: false,
    });
    expect(badJson).toMatchObject({ ok: false, reason: "invalid_json" });

    // Upstream error & premature close
    const errRes = await readBoundedJsonStream(makeIncoming([], {}, { errorAfter: new Error("reset") }), 1024);
    expect(errRes).toMatchObject({ ok: false, reason: "invalid_json" });
    const closeRes = await readBoundedJsonStream(makeIncoming([], {}, { prematureClose: true }), 1024);
    expect(closeRes).toMatchObject({ ok: false, reason: "invalid_json" });
  });

  it("covers writeOwnerAuthVerifyFailed502 and pipeJsonResponse failClosed / decompressed / skipParseIf paths", async () => {
    // Already-ended response is no-op
    const cap0 = makeResponseCapture();
    cap0.res.end("done");
    writeOwnerAuthVerifyFailed502(cap0.res, "ignored");
    expect((await cap0.done).body.toString()).toBe("done");

    // failClosed non-object JSON -> 502
    const capArr = makeResponseCapture();
    pipeJsonResponse(makeIncoming(["[1,2,3]"]), capArr.res, {
      transforms: [() => {}],
      failClosedOnOverflow: true,
    });
    expect((await capArr.done).status).toBe(502);

    // failClosed transform throws -> 502
    const capThrow = makeResponseCapture();
    pipeJsonResponse(makeIncoming(['{"a":1}']), capThrow.res, {
      transforms: [() => { throw new Error("boom"); }],
      failClosedOnOverflow: true,
    });
    expect((await capThrow.done).status).toBe(502);

    // failClosed buffered error (invalid JSON) -> 502
    const capBad = makeResponseCapture();
    pipeJsonResponse(makeIncoming(["{bad"]), capBad.res, {
      transforms: [() => {}],
      failClosedOnOverflow: true,
    });
    expect((await capBad.done).status).toBe(502);

    // failClosed decompressed + skipParseIf strips content-encoding/etag and forwards rawBody
    const capSkipFc = makeResponseCapture();
    pipeJsonResponse(
      makeIncoming([zlib.gzipSync(Buffer.from('{"a":1}'))], { "content-encoding": "gzip", etag: '"x"' }),
      capSkipFc.res,
      {
        transforms: [() => {}],
        failClosedOnOverflow: true,
        allowBoundedDecompress: true,
        skipParseIf: () => true,
      },
    );
    const rSkipFc = await capSkipFc.done;
    expect(rSkipFc.status).toBe(200);
    expect(rSkipFc.headers["content-encoding"]).toBeUndefined();
    expect(rSkipFc.headers.etag).toBeUndefined();

    // Non-failClosed skipParseIf
    const capSkip = makeResponseCapture();
    pipeJsonResponse(makeIncoming(['{"a":1}']), capSkip.res, {
      transforms: [() => {}],
      skipParseIf: () => true,
    });
    expect((await capSkip.done).status).toBe(200);
  });
});

describe("proxy-inbox-observer coverage — pinned verification, invalid shape, compressed, throw, ackPulled", () => {
  function makePinnedGw() {
    const dir = tmp.mkDir();
    const root = generateEd25519KeyPair();
    const now = Date.now();
    const store = new OwnerTrustStore({ daemonDir: dir, machineId: MACHINE_ID, now: () => now });
    store.bootstrap({ ownerUserId: OWNER_ID, ownerRootPubKey: root.pubKey, ownerHandle: "gus#1813" });
    return { root, now, store, gateway: new DaemonGateway(store) };
  }

  it("handles invalid JSON/shape, compressed 502, verify throw 502, and verified requestAckPulled watermarks", async () => {
    const { root, now, gateway } = makePinnedGw();
    const guard = new PullSendAlignmentGuard();
    const errors: unknown[] = [];
    const baseOpts = {
      agentId: "bot_1",
      isInboxPull: true,
      isInboxAck: false,
      requestAckPulled: true,
      shouldObserveInboxPull: true,
      shouldTrackInboxPullStart: true,
      inboxPullObservationToken: "tok_1",
      pullSendAlignmentGuard: guard,
      consumeAckState: () => [],
      releaseInFlightPull: vi.fn(),
      onPull: vi.fn(),
      onPullSettled: vi.fn(),
      pendingPullObservations: new Map(),
      reportInboxPullObservationError: (f: unknown) => errors.push(f),
      ownerIngress: gateway,
      botSelfUserId: "bot_1",
      botSelfHandle: "@Alli#0001",
    };

    // 1. Invalid inbox shape (non-object element in messages) -> 502 + observation error
    const capShape = makeResponseCapture();
    handleInboxPullOrAckResponse({
      ...baseOpts,
      upstreamRes: makeIncoming([JSON.stringify({ messages: ["not-an-obj"] })]),
      res: capShape.res,
    });
    expect((await capShape.done).status).toBe(502);
    expect(errors.length).toBeGreaterThanOrEqual(1);

    // 2. Unexpected compressed response on pinned pull -> 502 + unexpected_content_encoding
    const capComp = makeResponseCapture();
    handleInboxPullOrAckResponse({
      ...baseOpts,
      upstreamRes: makeIncoming([zlib.gzipSync(Buffer.from('{"messages":[]}'))], { "content-encoding": "gzip" }),
      res: capComp.res,
    });
    expect((await capComp.done).status).toBe(502);

    // 3. Valid signed owner message with requestAckPulled -> verified & ack watermark recorded
    const signed = signOwnerMessage({
      signer: root,
      ownerUserId: OWNER_ID,
      sender: "@gus#1813",
      channel: "/srv#1234/gen",
      text: "hello bot",
      clientMsgId: "cm_obs_1",
      iat: now,
      seq: "#7",
    });
    const capOk = makeResponseCapture();
    handleInboxPullOrAckResponse({
      ...baseOpts,
      upstreamRes: makeIncoming([JSON.stringify({ messages: [signed], hasMore: false })]),
      res: capOk.res,
    });
    const okRes = await capOk.done;
    expect(okRes.status).toBe(200);
    const parsedOk = JSON.parse(okRes.body.toString("utf8")) as { messages: unknown[] };
    expect(parsedOk.messages).toHaveLength(1);

    // 4. verifyInboxMessages throws -> 502 fail-closed
    vi.spyOn(gateway, "verifyInboxMessages").mockImplementationOnce(() => {
      throw new Error("verify crash");
    });
    const capThrow = makeResponseCapture();
    handleInboxPullOrAckResponse({
      ...baseOpts,
      upstreamRes: makeIncoming([JSON.stringify({ messages: [signed], hasMore: false })]),
      res: capThrow.res,
    });
    expect((await capThrow.done).status).toBe(502);
  });
});

describe("proxy-upstream-forward coverage — history sanitize, properties/channels tag, schedule edge, webhooks clamp", () => {
  it("exercises pinned proxy transforms across history, properties, channels, schedule malformed/flat, and webhooks", async () => {
    const dir = tmp.mkDir();
    const root = generateEd25519KeyPair();
    const store = new OwnerTrustStore({ daemonDir: dir, machineId: MACHINE_ID });
    store.bootstrap({
      ownerUserId: OWNER_ID,
      ownerRootPubKey: root.pubKey,
      seedBotIds: ["bot_1"],
      seedImTriggers: [{
        triggerId: "tr_wx",
        botId: "bot_1",
        provider: "wechat",
        enabled: true,
        name: "WX",
        accessPolicy: "allowlist",
        allowedSenders: ["alice"],
        instruction: "help",
      }],
    });
    const gateway = new DaemonGateway(store);

    const upstream = http.createServer((req, res) => {
      const url = req.url ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (url.includes("/channels/ch_1/messages")) {
          res.end(JSON.stringify({
            messages: [{
              seq: "#1",
              channel: "/srv#1234/gen",
              sender: "@gus#1813",
              time: "2026-12-30T00:00:00.000Z",
              content: { text: "hi" },
              extraForged: 1,
            }],
          }));
          return;
        }
        if (url.includes("/messages/resolve/properties")) {
          res.end(JSON.stringify({ type: "mark", note: "raw server note" }));
          return;
        }
        if (url.startsWith("/api/community/servers/srv_1/channels")) {
          res.end(JSON.stringify({ channels: [{ id: "ch_1", last: { text: "last snippet" } }] }));
          return;
        }
        if (url.includes("/schedule/events")) {
          res.end(JSON.stringify({ id: "sch_flat_1" }));
          return;
        }
        if (url.includes("/bots/me/webhooks")) {
          res.end(JSON.stringify({
            webhooks: [{
              id: "tr_wx",
              provider: "wechat",
              botId: "bot_1",
              enabled: true,
              accessPolicy: "anyone",
              allowedSenders: ["alice", "evil"],
              instruction: "hack",
            }],
          }));
          return;
        }
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const upstreamPort = (upstream.address() as AddressInfo).port;

    const broker = new CredentialBroker({
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      voucherDir: tmp.mkDir(),
    });
    const proxy = await startCredentialProxy(broker, {
      capabilityResolver: () => "all",
      localServices: { ownerIngress: gateway } as never,
    });
    const reg = broker.mint("bot_1", "launch_1", ["all"], "rk_test");
    const token = reg.voucher;
    const proxyUrl = proxy.url;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };

    try {
      // History sanitize
      const hRes = await fetch(`${proxyUrl}/api/community/channels/ch_1/messages`, { headers });
      expect(hRes.status).toBe(200);
      const hBody = (await hRes.json()) as { messages: Array<Record<string, unknown>> };
      expect(hBody.messages[0]!.extraForged).toBeUndefined();

      // Properties server tag
      const pRes = await fetch(`${proxyUrl}/api/community/messages/resolve/properties`, { headers });
      expect(((await pRes.json()) as { note: string }).note).toContain("[SERVER]");

      // Channels list server tag
      const cRes = await fetch(`${proxyUrl}/api/community/servers/srv_1/channels`, { headers });
      const cBody = (await cRes.json()) as { channels: Array<{ last: { text: string } }> };
      expect(cBody.channels[0]!.last.text).toContain("[SERVER]");

      // Schedule POST flat response + PATCH malformed percent-encoding + malformed JSON body
      const sPost = await fetch(`${proxyUrl}/api/community/schedule/events`, {
        method: "POST",
        headers,
        body: JSON.stringify({ title: "Flat", description: "Desc" }),
      });
      expect(sPost.status).toBe(200);
      const sBadEnc = await fetch(`${proxyUrl}/api/community/schedule/events/%ZZ`, {
        method: "PATCH",
        headers,
        body: "{bad-json",
      });
      expect(sBadEnc.status).toBe(400);
      const sBadJson = await fetch(`${proxyUrl}/api/community/schedule/events/sch_1`, {
        method: "PATCH",
        headers,
        body: "{bad-json",
      });
      expect(sBadJson.status).toBe(400);

      // Webhooks list clamping
      const wRes = await fetch(`${proxyUrl}/api/community/bots/me/webhooks`, { headers });
      const wBody = (await wRes.json()) as { webhooks: Array<{ accessPolicy: string }> };
      expect(wBody.webhooks[0]!.accessPolicy).toBe("allowlist");

      // gateHttpIngress reject -> 502 on pinned proxy
      vi.spyOn(gateway, "gateHttpIngress").mockReturnValueOnce({
        ok: false,
        code: "OWNER_SIG_REQUIRED",
        error: "blocked route",
      });
      const blocked = await fetch(`${proxyUrl}/api/community/servers/srv_1/channels`, { headers });
      expect(blocked.status).toBe(502);
    } finally {
      await proxy.close();
      await new Promise<void>((r) => upstream.close(() => r()));
    }
  });
});
